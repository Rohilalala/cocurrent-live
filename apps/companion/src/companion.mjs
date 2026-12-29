// The companion process body (PLAN §4, §7.5, §7.7, §8.3): saved source -> reserved, durable,
// idempotent uploads; observed presence; paged event receipt. One per bound worktree.
//
// Capture is the existing demo wrapper (real Chokidar watcher, full baseline-relative overlay,
// coherence retries, verified private blob store). This module adds only the transport around it:
// server-owned pins and floors, a durable reservation per sequence, crash reconciliation, and the
// heartbeat and event loops. The server alone decides admission.
import { AsyncResource } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
// The one definition of a capture's content identity, shared with the server (build contracts first).
import { CAPTURE_UNDETERMINED, captureDigest } from '../../../packages/contracts/dist/capture.js';
import { startDemoCapture } from '../demo/index.mjs';
import { createCaptureBlock } from './capture-block.mjs';
import { ownChanges } from './changes.mjs';
import { openTransportStore } from './store.mjs';
import { TransportUnavailable, createTransport, refusalReason, verdict } from './transport.mjs';

export const DEFAULT_CADENCE = Object.freeze({ heartbeatMs: 15_000, pollMs: 5_000, pageLimit: 200 });

/** No such route: this server compares nothing, and is not asked again. */
const notCompared = (answer) => answer.status === 404 && answer.body?.error?.message === 'no such route';

export class CompanionRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CompanionRefusal';
    this.code = code;
  }
}

/** While the head is unacknowledged another heartbeat starts every 1 to 1.5 s, whether or not the
 * earlier ones were answered: at most one a second, and companions that lost the same server do not
 * come back to it in step. */
const HEARTBEAT_RETRY_MS = 1_000;
const HEARTBEAT_JITTER_MS = 500;
/** A heartbeat waits this long for its answer, so few are ever waiting; one of them at a time
 * waits the longer time, so a slow server is still heard. */
const HEARTBEAT_ANSWER_MS = 5_000;
const PATIENT_ANSWER_MS = 30_000;
/** The clean stop's last heartbeat does not wait long for an answer. */
const LAST_HEARTBEAT_MS = 2_000;
/** How long a stop waits for what is under way, and then for the pending upload. */
const STOP_DRAIN_MS = 4_000;
/** The delivered check sends the same undelivered head again no sooner than this. */
const RESEND_MS = 30_000;
/** Refusals that the same source gets every time. The others can come from bytes damaged on the
 * way or from the room's blob store, so the same source is tried again, less and less often. */
const FINAL_REFUSALS = new Set([
  'BLOB_CREDENTIAL_REFUSED', 'SNAPSHOT_SCHEMA_INVALID', 'SNAPSHOT_NOT_CANONICAL', 'SNAPSHOT_PATH_REFUSED', 'OVERLAY_TOO_LARGE',
]);
/** A capture that failed through a fault is taken again after this, doubling until the 30 s sweep. */
const RECAPTURE_MS = 2_000;
const SWEEP_MS = 30_000;
/** A save the server has no room for is offered again no sooner than this: each try re-sends
 * its files. The server names the same time in Retry-After. */
const STORAGE_RETRY_MS = 30_000;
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

/** `promise`, or nothing once `ms` has passed. Never rejects. */
function within(ms, promise) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((done) => { timer = setTimeout(done, ms); }),
  ]).finally(() => clearTimeout(timer));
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
 * @param {number} [o.storageRetryMs]  the wait before a save refused for lack of room goes again
 */
export async function runCompanion({
  origin, credential, roomId, worktree, stateDir,
  heartbeatMs = DEFAULT_CADENCE.heartbeatMs,
  pollMs = DEFAULT_CADENCE.pollMs,
  pageLimit = DEFAULT_CADENCE.pageLimit,
  log = () => {},
  fetchImpl,
  storageRetryMs = STORAGE_RETRY_MS,
}) {
  const transport = createTransport({ origin, credential, ...(fetchImpl ? { fetchImpl } : {}) });

  async function readPins() {
    const answer = await transport.latest(roomId);
    if (verdict(answer) !== 'ok') {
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
  // Everything stop() touches is declared before the first request: an answer can end the companion.
  let stopping = false;
  // Set once stop has waited long enough: nothing starts any more.
  let dead = false;
  // The server said this participant finished or left.
  let ended = false;
  let capture = null;
  let capturing = null;
  let recaptureTimer = null;
  let recaptureMs = RECAPTURE_MS;
  let beatTimer = null;
  let heartbeatTimer = null;
  let poll = null;
  // The heartbeats waiting for an answer, each with the time it left.
  const waiting = new Map();
  const done = Promise.withResolvers();
  // Set when the server holds a block this companion does not: the next capture is sent even when
  // it equals the last accepted manifest.
  let resend = false;
  let resendFor = null;
  let resentAt = 0;
  // The last manifest the server refused for its content, and how often in a row.
  let refusedContent = null;
  // The delivered check: the digest of the latest capture, sent or not (CAPTURE_UNDETERMINED while
  // the state is not determined), reported on every heartbeat as captureHead. It is set as soon as
  // the overlay is known, and nothing is uploaded until the server has acknowledged it.
  let head = CAPTURE_UNDETERMINED;
  let ackedHead = null;
  // Whether the server takes a save that goes without some files and names them. Not until it has
  // said so: an older one would be sent nothing it could take for the whole save.
  let partial = false;
  // What the last capture left out, to log it once.
  let saidLeftOut = '';
  // What the newest heartbeat carried, its captureOrder, and the order of the first of the
  // unbroken run of heartbeats that carried that head.
  let sentHead = null;
  let sentBlock = null;
  let newestOrder = 0;
  let runStart = 0;
  let judgedOrder = 0;
  // The captureOrder the server held when it last ignored one of ours.
  let orderFloor = 0;
  let lastStart = -Infinity;
  let failed = false;
  let patientWaiting = false;
  const retryCapture = () => {
    if (stopping || recaptureTimer !== null || recaptureMs >= SWEEP_MS) return;
    recaptureTimer = setTimeout(() => { recaptureTimer = null; recaptureMs *= 2; capture?.recapture(); }, recaptureMs);
  };
  const captured = () => { clearTimeout(recaptureTimer); recaptureTimer = null; recaptureMs = RECAPTURE_MS; };
  // A new head or a changed block is sent at once, not on the next 15 s heartbeat: a finish or
  // leave in between would otherwise keep a stale snapshot.
  const announce = () => { if (head !== sentHead) soon(); };
  const block = createCaptureBlock(() => soon());

  const blobsDirOf = () => path.join(realpathSync(stateDir), 'blobs');
  const isPending = (sequence) => store.pending().some((p) => p.sequence === sequence);
  // The manifest the server had no room for, until when it waits, and what was last said.
  let noRoom = null;
  let noRoomSaid = null;
  /** An answer that leaves the manifest pending. A full store is said once, in plain words. */
  function waits(manifest, answer) {
    if (answer.status !== 507) return;
    const reason = refusalReason(answer);
    noRoom = { sequence: manifest.sequence, until: performance.now() + storageRetryMs };
    if (noRoomSaid === reason) return;
    noRoomSaid = reason;
    log('storage_full', {
      sequence: manifest.sequence,
      reason,
      message: `Your latest save has not reached the room: ${answer.body?.error?.message ?? 'the server has no room for it'}. It stays on this computer and is sent by itself once there is room; you do not need to save again.`,
    });
  }

  /**
   * Which of the manifest's files are this person's own change, and what each started from, sent
   * beside the manifest: whichever arrives second starts the comparison. Nothing here holds up a
   * save, and whatever fails leaves a file, or this save, uncompared.
   * What did not get through for now (a fault, 429, 507) is told again after the next acknowledged
   * heartbeat; what the server refuses for what it is (400, 413) waits for a change.
   */
  let comparing = true;
  /** Starting versions the server holds and the last list named: each goes over the wire once. */
  const sentStarts = new Set();
  /** What has been hashed and looked up, kept across saves (changes.mjs). */
  const changesCache = {};
  let untold = null;
  let telling = null;
  /** One telling at a time, in order; a superseded one stops by itself. */
  function tellChanges(manifest) {
    const run = (telling ?? Promise.resolve()).then(() => tell(manifest)).finally(() => { if (telling === run) telling = null; });
    telling = run;
    return run;
  }
  async function tell(manifest) {
    if (!comparing || dead) return;
    const superseded = () => dead || store.pending().some((p) => p.sequence > manifest.sequence)
      || (store.lastAccepted()?.sequence ?? 0) > manifest.sequence;
    const keep = (answer) => {
      // No such route: this server compares nothing, and is not asked again.
      if (notCompared(answer)) comparing = false;
      else {
        if (verdict(answer) === 'fault') untold = manifest;
        log('changes_refused', { sequence: manifest.sequence, status: answer.status, reason: refusalReason(answer) });
      }
    };
    untold = null;
    try {
      const own = await ownChanges({
        worktree, baseCommit: manifest.baseCommit, files: manifest.files, cache: changesCache,
        read: (file) => readFile(path.join(blobsDirOf(), file.sha256)),
      });
      const named = new Set(own.files.map((f) => f.start));
      for (const sha256 of sentStarts) if (!named.has(sha256)) sentStarts.delete(sha256);
      for (const [sha256, bytes] of own.blobs) {
        if (sentStarts.has(sha256)) continue;
        if (superseded()) return;
        const put = await transport.putOriginal(roomId, sha256, bytes);
        if (verdict(put) === 'ok') sentStarts.add(sha256);
        // A refused original only leaves its path uncompared: the list still goes.
        else if (notCompared(put) || verdict(put) === 'fault') return keep(put);
      }
      if (superseded()) return;
      const answer = await transport.postChanges(roomId, { sequence: manifest.sequence, files: own.files });
      if (verdict(answer) !== 'ok') keep(answer);
    } catch (error) {
      if (!dead) untold = manifest;
      log('changes_error', { sequence: manifest.sequence, code: error?.code ?? error?.status ?? error?.name });
    }
  }

  /** Upload one prepared manifest; only the server's answer settles it. It gives up, between
   * requests, once a newer capture has superseded it. */
  async function send(manifest) {
    try {
      for (const entry of manifest.files) {
        if (entry.operation !== 'upsert') continue;
        if (!isPending(manifest.sequence)) return;
        const bytes = readFileSync(path.join(blobsDirOf(), entry.sha256));
        if (sha256Hex(bytes) !== entry.sha256) {
          throw new CompanionRefusal('LOCAL_BLOB_CORRUPT', `local blob ${entry.sha256} does not match`);
        }
        const put = await transport.putBlob(roomId, entry.sha256, bytes);
        if (verdict(put) === 'fault') return waits(manifest, put);
        if (verdict(put) === 'refused') return refused(manifest, put, RECORDED_BLOB, 'blob_refused');
      }
      if (!isPending(manifest.sequence)) return;
      void tellChanges(manifest);
      const answer = await transport.postSnapshot(roomId, manifest);
      if (verdict(answer) === 'fault') return waits(manifest, answer);
      if (verdict(answer) === 'refused') return refused(manifest, answer, RECORDED_SNAPSHOT, 'snapshot_refused');
      store.settle(manifest.sequence, 'accepted', answer.body.data);
      noRoom = null;
      noRoomSaid = null;
      block.accepted(manifest.sequence);
      refusedContent = null;
      // The admission cleared any block the server recorded, and the server dropped a reason this
      // companion reported while that stood: restate a block that still holds at once.
      if (block.reason !== null) soon();
      counters.accepted += 1;
      if (answer.body.data.replayed) counters.replayed += 1;
      log('snapshot_accepted', {
        sequence: manifest.sequence,
        manifestHash: manifest.manifestHash,
        replayed: answer.body.data.replayed,
      });
    } catch (error) {
      if (!(error instanceof TransportUnavailable)) throw error;
      counters.unreachable += 1;
      log('snapshot_pending', { sequence: manifest.sequence, reason: 'unreachable' });
    }
  }

  function refused(manifest, answer, recorded, code) {
    const reason = refusalReason(answer);
    // A superseded manifest says nothing about the capture that replaced it.
    if (recorded.has(reason) && isPending(manifest.sequence)) {
      block.serverRefused(code);
      const again = unchangedFrom(refusedContent?.manifest ?? null, manifest);
      refusedContent = { manifest, at: performance.now(), count: again ? refusedContent.count + 1 : 1, final: FINAL_REFUSALS.has(reason) };
    }
    store.settle(manifest.sequence, 'refused', { status: answer.status, reason });
    counters.refused += 1;
    // A credential in a file name: the server's sentence names the directory and the provider,
    // never the file name.
    const named = answer.body?.error?.details?.[1] === 'CREDENTIAL_REFUSED';
    log('snapshot_refused', { sequence: manifest.sequence, reason, ...(named && { message: answer.body.error.message }) });
    if (reason === 'PARTICIPANT_FINISHED') finished();
  }

  /** The same source the server refused for its content, not yet due again. */
  const stillRefused = (manifest) => unchangedFrom(refusedContent?.manifest ?? null, manifest)
    && (refusedContent.final || (refusedContent.count > 1
      && performance.now() - refusedContent.at < RESEND_MS * 2 ** Math.min(refusedContent.count - 2, 3)));

  // Bound here, outside any capture: a stop asked for from a capture's own async stack would not
  // wait for that capture, and would close the store under it.
  const finished = AsyncResource.bind(() => {
    ended = true;
    void stop('participant_finished');
  });

  // One upload at a time, so an older manifest's admission can never land after a newer capture's
  // refusal and clear the block that refusal recorded. It runs beside the captures, never in them.
  let uploading = null;
  let uploadAgain = false;
  async function uploads() {
    await Promise.resolve(); // `uploading` is assigned before anything here can finish
    try {
      await uploadPending();
    } catch (error) {
      log('loop_error', { loop: 'upload', code: error?.code ?? error?.name });
    } finally {
      uploading = null;
    }
  }
  const mayUpload = () => !dead && !ended && ackedHead === head;
  async function uploadPending() {
    while (uploadAgain) {
      uploadAgain = false;
      // Nothing is uploaded until the server holds the current head, so whatever happens to the
      // upload, the room knows what this participant saved.
      for (let tried = 0; mayUpload();) {
        const pending = store.pending();
        // Left by a companion that did not measure its manifest: the server would refuse it unread.
        // Dropped before anything is superseded, so an older sendable one is still delivered. No block:
        // it says nothing about the worktree now, which the next capture judges (and until then
        // the head is undetermined, so the room does not pass).
        while (pending.length > 0 && oversized(pending.at(-1).manifest)) {
          const { sequence, manifest } = pending.pop();
          store.settle(sequence, 'abandoned', { reason: 'manifest_too_large' });
          log('capture_error', { reason: 'manifest_too_large', code: 'overlay_cap_exceeded', files: manifest.files.length });
        }
        const newest = pending.at(-1);
        if (newest === undefined || newest.sequence <= tried) break;
        // A newer save is tried at once; the same one waits.
        if (noRoom?.sequence === newest.sequence && performance.now() < noRoom.until) break;
        tried = newest.sequence;
        // Only the newest state is worth delivering.
        store.supersede(newest.sequence);
        await send(newest.manifest);
      }
    }
  }
  /** Send what is pending, or have the running upload look again. */
  function upload() {
    uploadAgain = true;
    return (uploading ??= uploads());
  }

  /** A heartbeat now, or a second after the last one while heartbeats are failing or unanswered. */
  function soon() {
    if (stopping || ended) return;
    const now = performance.now();
    const troubled = failed || [...waiting.values()].some((left) => now - left > HEARTBEAT_RETRY_MS);
    const wait = troubled ? lastStart + HEARTBEAT_RETRY_MS - now : 0;
    if (wait <= 0) return void beat();
    clearTimeout(beatTimer);
    beatTimer = setTimeout(() => { beatTimer = null; void beat(); }, wait);
  }

  /** A heartbeat that got no acknowledgement leaves the pending manifest waiting: say so. */
  function unacknowledged() {
    failed = true;
    const pending = ackedHead === head ? undefined : store.pending().at(-1);
    if (pending === undefined) return;
    counters.unreachable += 1;
    log('snapshot_pending', { sequence: pending.sequence, reason: 'unreachable' });
  }

  /** Start one heartbeat, whatever is still waiting. */
  function beat(options) {
    if (dead) return Promise.resolve();
    const run = oneBeat(options)
      .catch((error) => log('loop_error', { loop: 'heartbeat', code: error?.code ?? error?.name }))
      .finally(() => waiting.delete(run));
    waiting.set(run, lastStart);
    return run;
  }

  async function oneBeat({ withinMs } = {}) {
    const patient = withinMs === undefined && !patientWaiting;
    const reported = head;
    const order = store.nextBeat(orderFloor);
    newestOrder = order;
    lastStart = performance.now();
    sentBlock = block.reason;
    // Another head on the wire: what the server holds is unknown until it answers. Losing a
    // heartbeat that repeats the acknowledged one changes nothing there.
    if (reported !== sentHead) { sentHead = reported; runStart = order; ackedHead = null; }
    clearTimeout(beatTimer);
    beatTimer = null;
    // Unacknowledged: another follows, without waiting for this one's answer.
    if (ackedHead !== head && !stopping) {
      beatTimer = setTimeout(() => {
        beatTimer = null;
        if (!stopping && !ended && (ackedHead !== head || block.reason !== sentBlock)) void beat();
      }, HEARTBEAT_RETRY_MS + Math.random() * HEARTBEAT_JITTER_MS);
    }
    const accepted = counters.accepted;
    let answer;
    if (patient) patientWaiting = true;
    try {
      answer = await transport.heartbeat({
        projectId: roomId,
        sessionId: binding.sessionId,
        epochId: binding.epochId,
        specRevision: binding.specRevision,
        intentRevision: binding.intentRevision,
        lastSnapshotSequence: store.lastAccepted()?.sequence ?? 0,
        ...(sentBlock !== null && { captureBlocked: sentBlock }),
        captureHead: reported,
        captureOrder: order,
      }, { withinMs: withinMs ?? (patient ? PATIENT_ANSWER_MS : HEARTBEAT_ANSWER_MS) });
    } catch (error) {
      if (!(error instanceof TransportUnavailable)) throw error;
      return unacknowledged();
    } finally {
      if (patient) patientWaiting = false;
    }
    const outcome = verdict(answer);
    if (outcome !== 'ok') {
      unacknowledged();
      // The code only: a refusal's details may name a property. Never retried without
      // captureBlocked, which would let the server treat a stale snapshot as current again.
      log('heartbeat_refused', { status: answer.status, code: answer.body?.error?.code ?? null });
      // Repeating will not change the server's own refusal: it waits for the period, or the poll.
      if (outcome === 'refused' && order === newestOrder && reported === head) { clearTimeout(beatTimer); beatTimer = null; }
      if (outcome === 'refused' && refusalReason(answer) === 'PARTICIPANT_FINISHED') finished();
      return;
    }
    counters.heartbeats += 1;
    log('heartbeat', { observedAt: answer.body.data.observedAt });
    const recovered = failed;
    failed = false;
    partial = answer.body.data.partialSaves === true;
    const { captureIgnored, captureOrder: heldOrder, captureBlocked: held } = answer.body.data;
    if (captureIgnored) {
      // Overtaken by a later one of ours is normal. The newest one ignored, or a number above all
      // of ours, means a lost state directory: number past it and beat again at once.
      if (order === newestOrder || heldOrder > newestOrder) {
        orderFloor = heldOrder;
        // Awaited as part of this one: the start-up resend waits for an acknowledgement.
        if (!stopping) return beat();
      }
      return;
    }
    // A later heartbeat carried another head: this answer says nothing about what the server holds.
    if (order < runStart) return;
    const before = ackedHead;
    ackedHead = reported;
    if (untold !== null && telling === null) void tellChanges(untold);
    // The head is acknowledged, or contact is back: send what is pending now.
    if (reported === head && (before !== reported || recovered)) void upload();
    if (reported !== head || order < judgedOrder) return;
    judgedOrder = order;
    // The server holds a block this companion does not: it refused an earlier upload whose source
    // has since been undone, so nothing new would be sent. Or the server's latest snapshot is not
    // the reported head and no upload of it is pending (a lost, superseded or refused upload, an
    // unchanged capture of a state the server never got). Either way the current state is sent
    // again, at most once per RESEND_MS for the same (block) or (head, server digest).
    const serverDigest = answer.body.data.snapshotDigest ?? null;
    // Not judged while a capture may still prepare it (the announcement always comes first), nor
    // when one was admitted since this heartbeat left.
    const settled = capture !== null && !capture.state().publishing && counters.accepted === accepted;
    // An undetermined state has nothing to send (and a recapture would count as a second one).
    const undelivered = settled && reported !== CAPTURE_UNDETERMINED && reported !== serverDigest
      && !store.pending().some((p) => captureDigest(p.manifest) === reported);
    const why = held !== undefined && block.reason === null ? `block:${held}`
      : undelivered ? `head:${reported}:${String(serverDigest)}` : null;
    if (why === null) {
      if (settled) resendFor = null;
    } else if (capture !== null && (resendFor !== why || performance.now() - resentAt >= RESEND_MS)) {
      const first = resendFor !== why;
      resendFor = why;
      resentAt = performance.now();
      resend = true;
      if (first && why.startsWith('block:')) log('server_block', { captureBlocked: held, message: 'the server refused an earlier upload; save any change to send a fresh capture' });
      else if (first) log('not_delivered', { message: 'the server does not hold the latest capture; sending it again' });
      capture.recapture();
    }
  }

  /** Page events into the inbox; the receipt follows the COMMITTED page, never precedes it. */
  async function pull() {
    for (;;) {
      const { throughSeq, reported } = store.cursor();
      const answer = await transport.events(roomId, throughSeq, pageLimit);
      if (verdict(answer) !== 'ok') return;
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
        if (verdict(receipt) === 'ok') {
          store.markReported(receipt.body.data.throughSeq);
          counters.receipts += 1;
          log('receipt', { throughSeq: receipt.body.data.throughSeq });
        }
      }
      if (!page.hasMore) return;
    }
  }

  // One tick at a time; a slow server never stacks ticks.
  function every(ms, task, name) {
    let running = null;
    const tick = () => {
      if (stopping || running !== null) return;
      running = Promise.resolve()
        .then(task)
        .catch((error) => log('loop_error', { loop: name, code: error?.code ?? error?.name }))
        .finally(() => { running = null; });
    };
    tick();
    const timer = setInterval(tick, ms);
    return { timer, drain: () => running };
  }

  async function stop(why = 'stopped') {
    if (stopping) return done.promise;
    stopping = true;
    clearTimeout(recaptureTimer);
    clearTimeout(beatTimer);
    clearInterval(heartbeatTimer);
    clearInterval(poll?.timer);
    const captureDone = Promise.resolve(capturing).then((c) => c?.stop());
    const underWay = () => Promise.allSettled([captureDone, uploading, telling, poll?.drain(), ...waiting.keys()]);
    await within(STOP_DRAIN_MS, Promise.all([captureDone, uploading, poll?.drain()]));
    if (!ended) {
      // A head the server has not acknowledged goes out once more: nothing else will tell it.
      if (ackedHead !== head) await within(LAST_HEARTBEAT_MS, beat({ withinMs: LAST_HEARTBEAT_MS }));
      await within(STOP_DRAIN_MS / 2, upload());
    }
    // Whatever still waits for an answer ends without one, and is waited for before the close.
    dead = true;
    transport.abort();
    await underWay();
    const sent = store.lastAccepted();
    if (ended && head !== (sent && captureDigest(sent))) {
      log('not_included', {
        message: 'your last saved changes were not included: this participant finished or left first. They are still in this folder; to add them, join the room again, declare your work and start the companion',
      });
    }
    clearTimeout(beatTimer);
    store.close();
    log('stopped', { why });
    done.resolve(why);
    return done.promise;
  }

  // `undetermined` first: a restart never leaves the last run's head standing for a pass.
  await beat({ withinMs: HEARTBEAT_ANSWER_MS });
  // Crash recovery BEFORE any new capture: the server answers a retry with its stored outcome.
  await within(HEARTBEAT_ANSWER_MS, upload());

  if (!stopping) {
    capturing = startDemoCapture({
      binding,
      stateDir,
      // The server owns the floor and the pins; they are re-read for every reservation.
      nextSequence: async () => {
        const latest = await readPins();
        if (dead) throw new CompanionRefusal('STOPPED', 'the companion is stopping');
        binding.specRevision = declaredRevision(latest);
        binding.intentRevision = latest.intentRevision;
        return store.reserve(latest.sequence ?? 0);
      },
      partial: () => partial,
      onOverlay: (overlay, leftOut) => {
        head = overlay === null ? CAPTURE_UNDETERMINED
          : captureDigest({ epochId: binding.epochId, baseCommit: overlay.baseCommit, files: overlay.files, ...leftOut });
        announce();
        // For whoever reads this computer's log: which file, and for a credential where. No value.
        const said = JSON.stringify(leftOut?.unsupported ?? []);
        if (said === saidLeftOut) return;
        saidLeftOut = said;
        if (leftOut?.unsupported === undefined) return;
        log('left_out', {
          count: leftOut.unsupported.length + (leftOut.unsupportedMore ?? 0),
          files: overlay.unsupported.slice(0, 20).map(({ path: file, reason, signature, line }) =>
            ({ path: file, reason, ...(signature && { signature, line }) })),
        });
      },
      // Returns once the manifest is durable: the upload runs beside the next capture.
      onSnapshot: ({ manifest }) => {
        if (dead) return;
        captured();
        // Never sent, and decided before superseding: an older pending manifest is still delivered.
        if (oversized(manifest)) {
          store.abandon(manifest.sequence);
          block.refused({ code: 'overlay_cap_exceeded' });
          log('capture_error', { reason: 'manifest_too_large', code: 'overlay_cap_exceeded', files: manifest.files.length });
          return;
        }
        // The same source is already waiting for its answer (the upload runs beside the captures).
        const [queued] = store.pending().slice(-1);
        if (queued !== undefined && unchangedFrom(queued.manifest, manifest)) {
          store.abandon(manifest.sequence);
          block.captured(queued.sequence);
          resend = false;
          counters.unchanged += 1;
          void upload();
          return;
        }
        // An older manifest still pending is never sent after this one. It may have been admitted
        // unseen (a lost answer), so the last accepted manifest no longer says what the server holds.
        const superseded = store.supersede(manifest.sequence);
        if (superseded > 0) log('snapshot_superseded', { sequence: manifest.sequence, superseded });
        // Skipping refused source is not "unchanged": the block stands and nothing counts as delivered.
        const same = superseded === 0 && !resend && unchangedFrom(store.lastAccepted(), manifest);
        if (same || stillRefused(manifest)) {
          store.abandon(manifest.sequence);
          if (same) block.unchanged();
          counters.unchanged += 1;
          return;
        }
        resend = false;
        block.captured(manifest.sequence);
        store.prepare(manifest.sequence, manifest);
        counters.sent += 1;
        log('snapshot_prepared', { sequence: manifest.sequence, manifestHash: manifest.manifestHash, files: manifest.files.length });
        void upload();
      },
      // A credential refusal names its reason, signature id, path and line, never any token byte.
      onError: ({ reason, error }) => {
        if (dead) return;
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
    capture = await capturing;
  }

  if (!stopping) {
    heartbeatTimer = setInterval(soon, heartbeatMs);
    soon();
    poll = every(pollMs, async () => {
      if (store.pending().length > 0) {
        // No heartbeat is due by itself after a refusal of the server's: ask again with the poll.
        if (ackedHead !== head && beatTimer === null) soon();
        void upload();
      }
      await pull();
    }, 'poll');
    log('started', { roomId, sessionId: binding.sessionId, epochId: binding.epochId });
  }

  return {
    stop,
    done: done.promise,
    state: () => ({ binding: { ...binding, worktree: undefined }, counters: { ...counters }, capture: capture?.state().counters }),
  };
}
