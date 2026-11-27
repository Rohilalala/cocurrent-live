// The companion process body (PLAN §4, §7.5, §7.7, §8.3): saved source -> reserved, durable,
// idempotent uploads; observed presence; paged event receipt. One per bound worktree.
//
// Capture is the existing demo wrapper (real Chokidar watcher, full baseline-relative overlay,
// coherence retries, verified private blob store). This module adds only the transport around it:
// server-owned pins and floors, a durable reservation per sequence, crash reconciliation, and the
// heartbeat and event loops. The server alone decides admission.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { startDemoCapture } from '../demo/index.mjs';
import { createCaptureBlock } from './capture-block.mjs';
import { openTransportStore } from './store.mjs';
import { TransportUnavailable, createTransport, refusalReason } from './transport.mjs';

export const DEFAULT_CADENCE = Object.freeze({ heartbeatMs: 15_000, pollMs: 5_000, pageLimit: 200 });

export class CompanionRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CompanionRefusal';
    this.code = code;
  }
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

// The server refuses a larger snapshot body before reading it (the same file it reads).
const { maxManifestBytes } = JSON.parse(
  readFileSync(new URL('../../../specs/transport-limits.json', import.meta.url), 'utf8'),
);
/** Over the server's snapshot body limit, measured as the server does: bytes of the sent JSON. */
export const oversized = (manifest) => Buffer.byteLength(JSON.stringify(manifest)) > maxManifestBytes;

/**
 * The spec revision a capture declares: the one the participant's EFFECTIVE INTENT was resolved
 * against, never the room's latest. Reading new pins is not a refresh; after an approval the
 * server keeps refusing until the participant re-resolves through context and change.
 */
const declaredRevision = (latest) => latest.intentSpecRevision ?? latest.specRevision;

/** Same saved source at the same pins as `previous`, so there is nothing new to send. */
function unchangedFrom(previous, manifest) {
  return previous !== null
    && JSON.stringify(previous.files) === JSON.stringify(manifest.files)
    && ['epochId', 'baseCommit', 'specRevision', 'intentRevision']
      .every((key) => previous[key] === manifest[key]);
}

/**
 * @param {object} o
 * @param {string} o.origin  server origin
 * @param {string} o.credential  device credential (never logged)
 * @param {string} o.roomId  the room's registry id (ws.<uuid>)
 * @param {string} o.worktree  the bound worktree: the only participant path this process opens
 * @param {string} o.stateDir  private per-binding state, outside the worktree and Git
 * @param {(event: string, fields: object) => void} [o.log]
 */
export async function runCompanion({
  origin, credential, roomId, worktree, stateDir,
  heartbeatMs = DEFAULT_CADENCE.heartbeatMs,
  pollMs = DEFAULT_CADENCE.pollMs,
  pageLimit = DEFAULT_CADENCE.pageLimit,
  log = () => {},
  fetchImpl,
}) {
  const transport = createTransport({ origin, credential, ...(fetchImpl ? { fetchImpl } : {}) });

  async function readPins() {
    const answer = await transport.latest(roomId);
    if (answer.status !== 200) {
      throw new CompanionRefusal(refusalReason(answer), 'the server refused this binding');
    }
    return answer.body.data;
  }

  const pins = await readPins();
  if (pins.participantState === 'finished' || pins.participantState === 'left') {
    throw new CompanionRefusal('PARTICIPANT_FINISHED', 'this participant finished or left; nothing is captured');
  }
  if (pins.epochId === null || pins.baseCommit === null) {
    throw new CompanionRefusal('ROOM_NOT_CONFIGURED', 'the room pins no epoch and baseline');
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const store = openTransportStore(path.join(stateDir, 'transport.sqlite'), {
    roomId,
    sessionId: pins.sessionId,
  });
  // A reservation that never got its manifest before a crash is abandoned; its number stays used.
  store.abandonUnprepared();

  const binding = {
    projectId: roomId,
    sessionId: pins.sessionId,
    epochId: pins.epochId,
    baseCommit: pins.baseCommit,
    specRevision: declaredRevision(pins),
    intentRevision: pins.intentRevision,
    worktree,
  };
  const counters = {
    sent: 0, accepted: 0, replayed: 0, refused: 0, unchanged: 0, unreachable: 0,
    pages: 0, receipts: 0, heartbeats: 0,
  };
  let stopping = false;
  let capture = null;
  // A change of the block is sent at once, not on the next 15 s heartbeat: a finish or leave in
  // between would otherwise keep a stale snapshot.
  let heartbeatNow = null;
  // Set when the server holds a block this companion does not: the next capture is sent even when
  // it equals the last accepted manifest, once per such block.
  let resend = false;
  let resendFor = null;
  const block = createCaptureBlock(() => heartbeatNow?.());
  const done = Promise.withResolvers();

  /** Upload one prepared manifest; only the server's answer settles it. */
  async function send(manifest, blobsDir) {
    try {
      for (const entry of manifest.files) {
        if (entry.operation !== 'upsert') continue;
        const bytes = readFileSync(path.join(blobsDir, entry.sha256));
        if (sha256Hex(bytes) !== entry.sha256) {
          throw new CompanionRefusal('LOCAL_BLOB_CORRUPT', `local blob ${entry.sha256} does not match`);
        }
        const put = await transport.putBlob(roomId, entry.sha256, bytes);
        if (put.status >= 500) return 'unreachable';
        if (put.status !== 200) {
          block.serverRefused('blob_refused');
          return refused(manifest, put);
        }
      }
      const answer = await transport.postSnapshot(roomId, manifest);
      if (answer.status >= 500) return 'unreachable';
      if (answer.status !== 200) {
        block.serverRefused('snapshot_refused');
        return refused(manifest, answer);
      }
      store.settle(manifest.sequence, 'accepted', answer.body.data);
      block.accepted(manifest.sequence);
      // The admission cleared any block the server recorded, and the server dropped a reason this
      // companion reported while that stood: restate a block that still holds at once.
      if (block.reason !== null) heartbeatNow?.();
      counters.accepted += 1;
      if (answer.body.data.replayed) counters.replayed += 1;
      log('snapshot_accepted', {
        sequence: manifest.sequence,
        manifestHash: manifest.manifestHash,
        replayed: answer.body.data.replayed,
      });
      return 'settled';
    } catch (error) {
      if (error instanceof TransportUnavailable) {
        counters.unreachable += 1;
        log('snapshot_pending', { sequence: manifest.sequence, reason: 'unreachable' });
        return 'unreachable';
      }
      throw error;
    }
  }

  function refused(manifest, answer) {
    const reason = refusalReason(answer);
    store.settle(manifest.sequence, 'refused', { status: answer.status, reason });
    counters.refused += 1;
    log('snapshot_refused', { sequence: manifest.sequence, reason });
    if (reason === 'PARTICIPANT_FINISHED') void stop('participant_finished');
    return 'settled';
  }

  const blobsDirOf = () => path.join(realpathSync(stateDir), 'blobs');

  // One upload at a time (reconcile and capture), so an older manifest's admission can never land
  // after a newer capture's refusal and clear the block that refusal recorded.
  let uploading = Promise.resolve();
  const serially = (task) => {
    const run = uploading.then(task);
    uploading = run.catch(() => {});
    return run;
  };

  /**
   * Re-send the newest prepared manifest the server has not answered, byte-for-byte. Older ones
   * are superseded: only the newest state is worth delivering (a capture also supersedes them).
   */
  const reconcile = () => serially(async () => {
    const newest = store.pending().at(-1);
    if (newest === undefined) return;
    store.supersede(newest.sequence);
    // Left by a companion that did not measure its manifest: the server would refuse it unread.
    if (oversized(newest.manifest)) {
      store.settle(newest.sequence, 'abandoned', { reason: 'manifest_too_large' });
      block.refused({ code: 'overlay_cap_exceeded' });
      log('capture_error', { reason: 'manifest_too_large', code: 'overlay_cap_exceeded', files: newest.manifest.files.length });
      return;
    }
    await send(newest.manifest, blobsDirOf());
  });

  // Crash recovery BEFORE any new capture: the server answers a retry with its stored outcome.
  await reconcile();

  capture = await startDemoCapture({
    binding,
    stateDir,
    // The server owns the floor and the pins; they are re-read for every reservation.
    nextSequence: async () => {
      const latest = await readPins();
      binding.specRevision = declaredRevision(latest);
      binding.intentRevision = latest.intentRevision;
      return store.reserve(latest.sequence ?? 0);
    },
    onSnapshot: ({ manifest, blobsDir }) => serially(async () => {
      // An older manifest still pending is never sent after this one. It may have been admitted
      // unseen (a lost answer), so the last accepted manifest no longer says what the server holds.
      const superseded = store.supersede(manifest.sequence);
      if (superseded > 0) log('snapshot_superseded', { sequence: manifest.sequence, superseded });
      if (superseded === 0 && unchangedFrom(store.lastAccepted(), manifest) && !resend) {
        store.abandon(manifest.sequence);
        block.unchanged();
        counters.unchanged += 1;
        return;
      }
      resend = false;
      if (oversized(manifest)) {
        store.abandon(manifest.sequence);
        block.refused({ code: 'overlay_cap_exceeded' });
        log('capture_error', { reason: 'manifest_too_large', code: 'overlay_cap_exceeded', files: manifest.files.length });
        return;
      }
      block.captured(manifest.sequence);
      store.prepare(manifest.sequence, manifest);
      counters.sent += 1;
      log('snapshot_prepared', { sequence: manifest.sequence, manifestHash: manifest.manifestHash, files: manifest.files.length });
      await send(manifest, blobsDir);
    }),
    // A credential refusal names its reason, signature id, path and line, never any token byte.
    onError: ({ reason, error }) => {
      block.refused(error);
      const found = error?.unsupported?.find((u) => u.reason === 'credential_content');
      log('capture_error', {
        reason,
        code: error?.code ?? error?.name,
        ...(found && { unsupported: found.reason, signature: found.signature, path: found.path, line: found.line }),
      });
    },
  });

  async function beat() {
    try {
      const answer = await transport.heartbeat({
        projectId: roomId,
        sessionId: binding.sessionId,
        epochId: binding.epochId,
        specRevision: binding.specRevision,
        intentRevision: binding.intentRevision,
        lastSnapshotSequence: store.lastAccepted()?.sequence ?? 0,
        ...(block.reason !== null && { captureBlocked: block.reason }),
      });
      if (answer.status === 200) {
        counters.heartbeats += 1;
        log('heartbeat', { observedAt: answer.body.data.observedAt });
        // The server holds a block this companion does not: it refused an earlier upload whose
        // source has since been undone, so nothing new would be sent. Send the current state once.
        const held = answer.body.data.captureBlocked;
        if (held !== undefined && block.reason === null) {
          if (resendFor !== held) {
            resendFor = held;
            resend = true;
            log('server_block', { captureBlocked: held, message: 'the server refused an earlier upload; save any change to send a fresh capture' });
            capture?.recapture();
          }
        } else resendFor = null;
      } else {
        // The code only: a refusal's details may name a property. Never retried without
        // captureBlocked, which would let the server treat a stale snapshot as current again.
        log('heartbeat_refused', { status: answer.status, code: answer.body?.error?.code ?? null });
        if (refusalReason(answer) === 'PARTICIPANT_FINISHED') void stop('participant_finished');
      }
    } catch (error) {
      if (!(error instanceof TransportUnavailable)) throw error;
    }
  }

  /** Page events into the inbox; the receipt follows the COMMITTED page, never precedes it. */
  async function pull() {
    for (;;) {
      const { throughSeq, reported } = store.cursor();
      const answer = await transport.events(roomId, throughSeq, pageLimit);
      if (answer.status !== 200) return;
      const page = answer.body.data;
      if (page.resetRequired) {
        store.resetCursor(page.headSequence);
        log('events_reset', { headSequence: page.headSequence });
        continue;
      }
      store.persistPage(page.items, page.nextCursor);
      counters.pages += 1;
      if (page.nextCursor > reported) {
        const receipt = await transport.receipt(roomId, page.nextCursor);
        if (receipt.status === 200) {
          store.markReported(receipt.body.data.throughSeq);
          counters.receipts += 1;
          log('receipt', { throughSeq: receipt.body.data.throughSeq });
        }
      }
      if (!page.hasMore) return;
    }
  }

  // One tick of each loop at a time; a slow server never stacks ticks.
  const loops = [];
  function every(ms, task, name) {
    let running = null;
    let again = false;
    const tick = () => {
      if (stopping || running !== null) return;
      running = Promise.resolve()
        .then(task)
        .catch((error) => log('loop_error', { loop: name, code: error?.code ?? error?.name }))
        .finally(() => { running = null; if (again) { again = false; tick(); } });
    };
    tick();
    const timer = setInterval(tick, ms);
    loops.push({ timer, drain: () => running });
    // Run now, or right after the tick in flight (which may carry the old state).
    return () => { again = running !== null; tick(); };
  }
  heartbeatNow = every(heartbeatMs, beat, 'heartbeat');
  every(pollMs, async () => { await reconcile(); await pull(); }, 'poll');
  log('started', { roomId, sessionId: binding.sessionId, epochId: binding.epochId });

  async function stop(why = 'stopped') {
    if (stopping) return done.promise;
    stopping = true;
    for (const loop of loops) clearInterval(loop.timer);
    await capture?.stop();
    await Promise.all(loops.map((loop) => loop.drain()));
    store.close();
    log('stopped', { why });
    done.resolve(why);
    return done.promise;
  }

  return {
    stop,
    done: done.promise,
    state: () => ({ binding: { ...binding, worktree: undefined }, counters: { ...counters }, capture: capture?.state().counters }),
  };
}
