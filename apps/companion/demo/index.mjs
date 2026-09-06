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
//   - No transport. `onSnapshot` is a local handoff, not server acceptance.
//
// SERIALIZATION. The scheduler's consumer callbacks are synchronous and are not
// awaited, so ALL async publication work - blob writes, `nextSequence()`,
// `onSnapshot` - happens inside the CAPTURE callback, which the scheduler does
// await. That keeps publication inside the single serialized operation without
// changing the scheduler's lifecycle: one capture at a time still means one
// publication at a time.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildSnapshot, captureOverlay, sha256Hex } from '../proof/lib/capture.mjs';
import { createRealWorktreeWatcher } from '../watcher/index.mjs';

/** Bounded retries for an incoherent capture. Never an unbounded spin. */
export const MAX_COHERENCE_ATTEMPTS = 3;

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
 * @param {({binding:object, reason:string, error:Error}) => Promise<void>|void} [options.onError]
 * @returns {Promise<{stop: () => Promise<void>, state: () => object, blobsDir: string}>}
 *   Resolves only after the real watcher reports readiness.
 */
export async function startDemoCapture({
  binding,
  stateDir,
  nextSequence,
  onSnapshot,
  onError = () => {},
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

  const worktree = path.resolve(binding.worktree);
  const sessionState = path.resolve(stateDir);
  // Session state must never live in the participant's source or in a shared
  // git directory: docs/SNAPSHOTS.md is explicit about that, and a blob store
  // inside the worktree would also feed itself back into the next capture.
  const insideWorktree = !path.relative(worktree, sessionState).startsWith('..')
    && !path.isAbsolute(path.relative(worktree, sessionState));
  if (insideWorktree || sessionState === worktree) {
    throw new TypeError(`stateDir must be outside the participant worktree: ${sessionState}`);
  }
  if (sessionState.split(path.sep).includes('.git')) {
    throw new TypeError('stateDir must never live inside a git directory');
  }

  const blobsDir = path.join(sessionState, 'blobs');
  mkdirSync(blobsDir, { recursive: true });

  // Bumped by stop(). A publication whose generation is stale belongs to a
  // binding nobody is listening to any more and is dropped before onSnapshot.
  let generation = 0;
  let stopped = false;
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
    const overlay = captureOverlay({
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
  async function captureAndPublish(request) {
    const startedGeneration = generation;
    counters.captures += 1;

    let coherent = null;
    let lastRefusal = null;
    for (let attempt = 1; attempt <= MAX_COHERENCE_ATTEMPTS; attempt += 1) {
      const { overlay, bytes } = captureWithBytes();
      if (!overlay.eligible) {
        // Conservative refusal is preserved exactly: unsupported relevant
        // source and undetermined state both block emission, and retrying will
        // not change either, so refuse immediately.
        counters.refused += 1;
        const refusal = new PublishRefusal(
          overlay.refusals.length ? 'overlay_incomplete' : 'overlay_ineligible',
          'capture is not eligible for a wire snapshot',
          { unsupported: overlay.unsupported, refusals: overlay.refusals },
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
      if (missing.length === 0) { coherent = { overlay, bytes }; break; }
      lastRefusal = new PublishRefusal(
        'capture_incoherent',
        `bytes missing for ${missing.length} upsert(s) after attempt ${attempt}`,
        { paths: missing.map((f) => f.path) },
      );
      counters.retries += 1;
    }

    if (coherent === null) {
      counters.refused += 1;
      await report(request.reason, lastRefusal);
      return { published: false, reason: lastRefusal.code };
    }

    const { overlay, bytes } = coherent;
    try {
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
    async stop() {
      if (stopped) return;
      stopped = true;
      generation += 1;
      // Awaits chokidar's close and the scheduler stop; any capture still in
      // flight is awaited and its publication suppressed above.
      await watcher.stop();
    },
    state() {
      return {
        binding,
        blobsDir,
        stopped,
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
export const __internals = { persistBlob, verifyPublished, createHash, statSync };
