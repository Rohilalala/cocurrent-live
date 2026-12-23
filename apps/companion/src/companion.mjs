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
// The one definition of a capture's content identity, shared with the server (build contracts first).
import { CAPTURE_UNDETERMINED, captureDigest } from '../../../packages/contracts/dist/capture.js';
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

/** While the head is unacknowledged a failed heartbeat is repeated after 1 to 1.5 s: at most one a
 * second, and companions that lost the same server do not come back to it in step. */
const HEARTBEAT_RETRY_MS = 1_000;
const HEARTBEAT_JITTER_MS = 500;
/** The clean stop's last heartbeat does not wait long for an answer. */
const LAST_HEARTBEAT_MS = 2_000;
/** A capture that failed through a fault is taken again after this, doubling until the 30 s sweep. */
const RECAPTURE_MS = 2_000;
const SWEEP_MS = 30_000;
// `wireId.participant` (server collab/participants.ts): `pt.` plus the row's UUID.
const PARTICIPANT_ID = /^pt\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Capture failures that say something about the source: trying again changes nothing by itself. */
const settledBySource = (error) => error?.unsupported?.length > 0 || error?.refusals?.length > 0
  || ['baseline_mismatch', 'overlay_cap_exceeded'].includes(error?.code);

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

// The server refuses a larger snapshot body before reading it, and records only these refusals as
// blob_refused / snapshot_refused (the same file it reads).
const { maxManifestBytes, recordedRefusals } = JSON.parse(
  readFileSync(new URL('../../../specs/transport-limits.json', import.meta.url), 'utf8'),
);
const RECORDED_BLOB = new Set(recordedRefusals.blob);
const RECORDED_SNAPSHOT = new Set(recordedRefusals.snapshot);
/** Over the server's snapshot body limit, measured as the server does: bytes of the sent JSON. */
export const oversized = (manifest) => Buffer.byteLength(JSON.stringify(manifest)) > maxManifestBytes;

/**
 * The spec revision a capture declares: the one the participant's EFFECTIVE INTENT was resolved
 * against, never the room's latest. Reading new pins is not a refresh; after an approval the
 * server keeps refusing until the participant re-resolves through context and change.
 */
const declaredRevision = (latest) => latest.intentSpecRevision ?? latest.specRevision;

/** Upload statuses that say nothing about the content: the manifest stays pending. */
const transient = (status) => status >= 500 || [408, 425, 429].includes(status);

/** Runs tasks one after another; a failed one does not stop the next. */
function queue() {
  let last = Promise.resolve();
  return (task) => {
    const run = last.then(task);
    last = run.catch(() => {});
    return run;
  };
}

/** Same saved source (captureDigest) at the same revisions as `previous`: nothing new to send. */
function unchangedFrom(previous, manifest) {
  return previous !== null
    && captureDigest(previous) === captureDigest(manifest)
    && ['specRevision', 'intentRevision'].every((key) => previous[key] === manifest[key]);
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
  // The server's value names a local file (a rejoin's store), so only its exact wire form is used.
  if (typeof pins.sessionId !== 'string' || !PARTICIPANT_ID.test(pins.sessionId)) {
    throw new CompanionRefusal('BAD_SESSION_ID',
      'the server sent a participant id in an unknown form; nothing was written. Check that this device is paired with your Cocurrent server');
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
  // The delivered check: the digest of the latest capture, sent or not (CAPTURE_UNDETERMINED while
  // the state is not determined), reported on every heartbeat as captureHead. It is set as soon as
  // the overlay is known, and nothing is uploaded until the server has acknowledged it.
  let head = CAPTURE_UNDETERMINED;
  let reportedHead = null;
  let ackedHead = null;
  // The captureOrder the server held when it last ignored one of ours.
  let orderFloor = 0;
  // The earliest the next heartbeat may leave after one got no acknowledgement (0: it got one),
  // and whether the server said this participant finished or left.
  let retryAt = 0;
  let ended = false;
  let pollNow = null;
  let recaptureTimer = null;
  let recaptureMs = RECAPTURE_MS;
  const retryCapture = () => {
    if (stopping || recaptureTimer !== null || recaptureMs >= SWEEP_MS) return;
    recaptureTimer = setTimeout(() => { recaptureTimer = null; recaptureMs *= 2; capture?.recapture(); }, recaptureMs);
  };
  const captured = () => { clearTimeout(recaptureTimer); recaptureTimer = null; recaptureMs = RECAPTURE_MS; };
  const announce = () => { if (head !== reportedHead) heartbeatNow?.(); };
  const block = createCaptureBlock(() => heartbeatNow?.());
  const done = Promise.withResolvers();

  /** Upload one prepared manifest; only the server's answer settles it. */
  async function send(manifest, blobsDir) {
    try {
      // The one place an upload starts: the server holds the current head first, so whatever
      // happens to the upload, the room knows what this participant saved.
      if (!(await acknowledged())) throw new TransportUnavailable();
      for (const entry of manifest.files) {
        if (entry.operation !== 'upsert') continue;
        const bytes = readFileSync(path.join(blobsDir, entry.sha256));
        if (sha256Hex(bytes) !== entry.sha256) {
          throw new CompanionRefusal('LOCAL_BLOB_CORRUPT', `local blob ${entry.sha256} does not match`);
        }
        const put = await transport.putBlob(roomId, entry.sha256, bytes);
        if (transient(put.status)) return 'unreachable';
        if (put.status !== 200) {
          if (RECORDED_BLOB.has(refusalReason(put))) block.serverRefused('blob_refused');
          return refused(manifest, put);
        }
      }
      const answer = await transport.postSnapshot(roomId, manifest);
      if (transient(answer.status)) return 'unreachable';
      if (answer.status !== 200) {
        if (RECORDED_SNAPSHOT.has(refusalReason(answer))) block.serverRefused('snapshot_refused');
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
      return 'accepted';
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
    if (reason === 'PARTICIPANT_FINISHED') finished();
    return 'settled';
  }

  function finished() {
    ended = true;
    void stop('participant_finished');
  }

  const blobsDirOf = () => path.join(realpathSync(stateDir), 'blobs');

  // One upload at a time (reconcile and capture), so an older manifest's admission can never land
  // after a newer capture's refusal and clear the block that refusal recorded.
  const serially = queue();
  // One heartbeat at a time, so their captureOrder reaches the server in order.
  const beating = queue();

  /** Whether the server holds the current head, telling it first if not. */
  async function acknowledged() {
    let ignored = false;
    const tell = () => beating(async () => { if (ackedHead !== head) ignored = await beat(); });
    await tell();
    // Once more when the number was ignored (this state directory is newer than the server's).
    if (ignored) await tell();
    return ackedHead === head;
  }

  /**
   * Re-send the newest prepared manifest the server has not answered, byte-for-byte. Older ones
   * are superseded: only the newest state is worth delivering (a capture also supersedes them).
   */
  const reconcile = () => serially(async () => {
    const pending = store.pending();
    // Left by a companion that did not measure its manifest: the server would refuse it unread.
    // Dropped before anything is superseded, so an older sendable one is still delivered.
    while (pending.length > 0 && oversized(pending.at(-1).manifest)) {
      const { sequence, manifest } = pending.pop();
      store.settle(sequence, 'abandoned', { reason: 'manifest_too_large' });
      block.refused({ code: 'overlay_cap_exceeded' });
      log('capture_error', { reason: 'manifest_too_large', code: 'overlay_cap_exceeded', files: manifest.files.length });
    }
    const newest = pending.at(-1);
    if (newest === undefined) return;
    store.supersede(newest.sequence);
    await send(newest.manifest, blobsDirOf());
  });

  // `undetermined` first: a restart never leaves the last run's head standing for a pass.
  await acknowledged();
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
    onOverlay: (overlay) => {
      head = overlay === null ? CAPTURE_UNDETERMINED
        : captureDigest({ epochId: binding.epochId, baseCommit: overlay.baseCommit, files: overlay.files });
      announce();
    },
    onSnapshot: ({ manifest, blobsDir }) => serially(async () => {
      captured();
      // Never sent, and decided before superseding: an older pending manifest is still delivered.
      if (oversized(manifest)) {
        store.abandon(manifest.sequence);
        block.refused({ code: 'overlay_cap_exceeded' });
        log('capture_error', { reason: 'manifest_too_large', code: 'overlay_cap_exceeded', files: manifest.files.length });
        return;
      }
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
      block.captured(manifest.sequence);
      store.prepare(manifest.sequence, manifest);
      counters.sent += 1;
      log('snapshot_prepared', { sequence: manifest.sequence, manifestHash: manifest.manifestHash, files: manifest.files.length });
      await send(manifest, blobsDir);
    }),
    // A credential refusal names its reason, signature id, path and line, never any token byte.
    onError: ({ reason, error }) => {
      block.refused(error);
      if (settledBySource(error)) captured();
      else retryCapture();
      // An ineligible overlay: undetermined state, or source the wire cannot carry (its digest
      // equals no sendable capture's). Other errors leave the head as onOverlay set it.
      if (error?.refusals?.length > 0) {
        head = CAPTURE_UNDETERMINED;
      } else if (error?.unsupported?.length > 0 && Array.isArray(error.files)) {
        head = captureDigest({ epochId: binding.epochId, baseCommit: error.baseCommit, files: error.files, unsupported: error.unsupported });
      }
      announce();
      const found = error?.unsupported?.find((u) => u.reason === 'credential_content');
      log('capture_error', {
        reason,
        code: error?.code ?? error?.name,
        ...(found && { unsupported: found.reason, signature: found.signature, path: found.path, line: found.line }),
      });
    },
  });

  /** One heartbeat. True when the server ignored its number, so another is wanted at once. */
  async function beat(options) {
    const wait = retryAt - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    let acked = false;
    // The server answered with a refusal that repeating will not change (401, 403, 404, 400).
    let definitive = false;
    try {
      const reported = head;
      reportedHead = reported;
      const order = store.nextBeat(orderFloor);
      const accepted = counters.accepted;
      // Another head on the wire: what the server holds is unknown until it answers. Losing a
      // heartbeat that repeats the acknowledged one changes nothing there.
      if (ackedHead !== reported) ackedHead = null;
      const answer = await transport.heartbeat({
        projectId: roomId,
        sessionId: binding.sessionId,
        epochId: binding.epochId,
        specRevision: binding.specRevision,
        intentRevision: binding.intentRevision,
        lastSnapshotSequence: store.lastAccepted()?.sequence ?? 0,
        ...(block.reason !== null && { captureBlocked: block.reason }),
        captureHead: reported,
        captureOrder: order,
      }, options);
      if (answer.status === 200) {
        counters.heartbeats += 1;
        log('heartbeat', { observedAt: answer.body.data.observedAt });
        // The server ignored this one's head and block (a lost state directory): number past
        // what it holds and beat again at once.
        if (answer.body.data.captureIgnored) {
          orderFloor = answer.body.data.captureOrder;
          acked = true; // the server answered: repeat at once, not after the retry pause
          heartbeatNow?.();
          return true;
        }
        ackedHead = reported;
        acked = true;
        // Contact is back: send what is pending now rather than on the next poll.
        if (retryAt !== 0) pollNow?.();
        // The server holds a block this companion does not: it refused an earlier upload whose
        // source has since been undone, so nothing new would be sent. Or the server's latest
        // snapshot is not the reported head and no upload of it is pending (a lost or superseded
        // upload, an unchanged capture of a state the server never got). Either way the current
        // state is sent once per (block) or (head, server digest).
        const held = answer.body.data.captureBlocked;
        const serverDigest = answer.body.data.snapshotDigest ?? null;
        // Not judged while a capture or upload may still deliver it (the announcement always
        // comes first), nor when one was admitted since this heartbeat left.
        const settled = capture !== null && !capture.state().publishing && counters.accepted === accepted;
        // An undetermined state has nothing to send (and a recapture would count as a second one).
        const undelivered = settled && reported !== CAPTURE_UNDETERMINED && reported !== serverDigest
          && !store.pending().some((p) => captureDigest(p.manifest) === reported);
        const why = held !== undefined && block.reason === null ? `block:${held}`
          : undelivered ? `head:${reported}:${String(serverDigest)}` : null;
        if (why === null) {
          if (settled) resendFor = null;
        } else if (capture !== null && resendFor !== why) {
          resendFor = why;
          resend = true;
          if (why.startsWith('block:')) log('server_block', { captureBlocked: held, message: 'the server refused an earlier upload; save any change to send a fresh capture' });
          else log('not_delivered', { message: 'the server does not hold the latest capture; sending it again' });
          capture.recapture();
        }
      } else {
        definitive = !transient(answer.status);
        // The code only: a refusal's details may name a property. Never retried without
        // captureBlocked, which would let the server treat a stale snapshot as current again.
        log('heartbeat_refused', { status: answer.status, code: answer.body?.error?.code ?? null });
        if (refusalReason(answer) === 'PARTICIPANT_FINISHED') finished();
      }
    } catch (error) {
      if (!(error instanceof TransportUnavailable)) throw error;
    } finally {
      retryAt = acked ? 0 : performance.now() + HEARTBEAT_RETRY_MS + Math.random() * HEARTBEAT_JITTER_MS;
      // Only a head the server has not acknowledged is retried, after a fault; anything else waits.
      if (!acked && !definitive && !ended && ackedHead !== head) heartbeatNow?.();
    }
    return false;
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
  heartbeatNow = every(heartbeatMs, () => beating(beat), 'heartbeat');
  pollNow = every(pollMs, async () => { await reconcile(); await pull(); }, 'poll');
  log('started', { roomId, sessionId: binding.sessionId, epochId: binding.epochId });

  async function stop(why = 'stopped') {
    if (stopping) return done.promise;
    stopping = true;
    clearTimeout(recaptureTimer);
    for (const loop of loops) clearInterval(loop.timer);
    await capture?.stop();
    await Promise.all(loops.map((loop) => loop.drain()));
    // A head the server has not acknowledged goes out once more: nothing else will tell it.
    if (!ended) await beating(async () => { if (ackedHead !== head) await beat({ withinMs: LAST_HEARTBEAT_MS }); });
    const sent = store.lastAccepted();
    if (ended && head !== (sent && captureDigest(sent))) {
      log('not_included', {
        message: 'your last saved changes were not included: this participant finished or left first. They are still in this folder; to add them, join the room again, declare your work and start the companion',
      });
    }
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
