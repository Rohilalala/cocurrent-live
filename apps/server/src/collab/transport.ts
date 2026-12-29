import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  assertCanonicalManifest,
  captureDigest,
  describeIssues,
  findCredentials,
  isTransportExcludedPath,
  manifestHash,
  transportLimits,
  validateDef,
  validateSnapshot,
  type EventPage as WireEventPage,
} from "@cocurrent/contracts";
import { decideSequence, verifyBlobs } from "../demo-runtime.js";
import { requireDevice, type DeviceActor } from "../pilot/auth.js";
import { credentialInPaths } from "../pilot/credential-gate.js";
import { PilotError, invalid, notFound } from "../pilot/errors.js";
import { StorageFull, onDisk, type Storage } from "../pilot/storage.js";
import { databaseBusy } from "../pool.js";
import { appendEvent, readEventPage } from "./events.js";
import { sayLeftOut } from "./left-out.js";
import {
  ROOM_COLUMNS,
  inSnapshot,
  wireId,
  type ParticipantRow,
  type RoomRow,
} from "./participants.js";
import { toSeq, withRoomLock } from "./rooms.js";
import type { CollabConflicts } from "./conflicts.js";
import type { CollabVerification } from "./verification.js";

/**
 * Companion transport (docs/mcp-collaboration/PLAN.md §8.3; ACCEPTANCE A09, A19, A07, A20's
 * route half): blobs, snapshots, the latest admitted sequence, heartbeats, event pages and
 * transport receipts, all under the device credential.
 *
 * The server never opens a participant path. Bytes arrive as request bodies, are verified against
 * their digest and written to this server's own room-scoped store
 * (`<pilot data dir>/collab/<room>/blobs/<sha256>`, 0700); a snapshot is admitted only when every
 * blob it names is in that store and hashes to its name. Room pins, the spec revision and the
 * participant's own effective intent revision come from the database, never from the manifest.
 */

export const MAX_BLOB_BYTES = 1_048_576;
/** docs/SNAPSHOTS.md: the included changed bytes of one overlay. */
export const MAX_OVERLAY_BYTES = 20 * 1_048_576;
/** specs/transport-limits.json: the companion never sends a larger manifest. */
const MAX_MANIFEST_BODY = transportLimits.maxManifestBytes;
const MAX_EVENT_PAGE = 200;
const SHA256 = /^[a-f0-9]{64}$/;
/** The protocol's registry id; a room selector outside it (a NUL byte, say) never reaches SQL. */
const ROOM_SELECTOR = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;

/** A refusal with a stable machine-readable reason as its first detail. */
export const refuse = (
  code: "INVALID_INPUT" | "CONFLICT" | "PAYLOAD_TOO_LARGE",
  reason: string,
  message: string,
  more: readonly string[] = [],
): PilotError => new PilotError(code, message, [reason, ...more]);

export function roomBlobDir(blobRoot: string, roomProjectId: string): string {
  return join(blobRoot, roomProjectId, "blobs");
}

/**
 * The device's participant in the room named by `selector` (its registry id), in any state but
 * `left` unless `includeLeft` (M7: a write from a participant that left is refused explicitly).
 * Another project's room, a room the device never joined and an absent room all answer the same
 * NOT_FOUND.
 */
export async function roomParticipant(
  db: { query: Pool["query"] },
  actor: DeviceActor,
  selector: string,
  includeLeft = false,
): Promise<{ participant: ParticipantRow; room: RoomRow }> {
  if (!ROOM_SELECTOR.test(selector))
    throw notFound("no such participant in a room of this project");
  const res = await db.query<
    { participant_id: string; participant_state: string; participant_member_id: string } & RoomRow
  >(
    `SELECT p.id AS participant_id, p.state AS participant_state,
            p.member_id AS participant_member_id, ${ROOM_COLUMNS}
       FROM collab_participants p JOIN collab_rooms r ON r.id = p.room_id
      WHERE r.project_id = $1 AND r.pilot_project_id = $2 AND p.device_id = $3
        AND ($4::boolean OR p.state <> 'left')
      ORDER BY (p.state NOT IN ('finished', 'left')) DESC, p.joined_at DESC, p.id DESC
      LIMIT 1`,
    [selector, actor.projectId, actor.deviceId, includeLeft],
  );
  const row = res.rows[0];
  if (row === undefined) throw notFound("no such participant in a room of this project");
  const { participant_id, participant_state, participant_member_id, ...room } = row;
  return {
    participant: {
      id: participant_id,
      room_id: room.id,
      device_id: actor.deviceId,
      member_id: participant_member_id,
      state: participant_state,
    },
    room,
  };
}

export const finishedRefusal = () =>
  refuse(
    "CONFLICT",
    "PARTICIPANT_FINISHED",
    "this participant finished or left; its retained contribution is fixed and no later source is admitted",
  );
export const ended = (state: string) => state === "finished" || state === "left";

/**
 * Owner decision: a refused upload is recorded as the participant's capture block by the server
 * itself, under the room lock and the same state guard as the heartbeat. Only a later admitted
 * snapshot clears these two reasons: one with a higher sequence than the refused manifest's, when
 * that is known (`capture_blocked_sequence`). A heartbeat never clears them; it may restate one
 * over no block (a companion whose refused upload an older admission cleared).
 */
const SERVER_BLOCKS = "('blob_refused', 'snapshot_refused')";
const SERVER_CODES = new Set(["blob_refused", "snapshot_refused"]);
/** specs/transport-limits.json: the companion reports exactly these as snapshot_refused. */
const RECORDED_SNAPSHOT_REFUSALS = new Set(transportLimits.recordedRefusals.snapshot);
/**
 * `sequence`: the refused manifest's, when it has one. A refused resend of a manifest no newer than
 * one already admitted says nothing about the current source, so it records nothing. The highest
 * refused sequence known is kept: a later refusal without one (a blob) never lowers it.
 */
async function recordRefusal(
  pool: Pool,
  by: string | null,
  room: RoomRow,
  participantId: string,
  reason: string,
  sequence: number | null = null,
  keep = false,
  // Over a storage limit: only a companion that reports no capture head needs a block, since the
  // head already leaves newer work out, and leaves it in again if the person undoes it.
  unannounced = false,
) {
  const record = (db: PoolClient) =>
    db.query(
      `UPDATE collab_participants
          SET capture_blocked = $2,
              -- Refused for room, not content: a released companion sends the SAME manifest again,
              -- and admitting it must clear this, so it is recorded as one below (cleared by $3 on).
              capture_blocked_sequence =
                GREATEST(capture_blocked_sequence, $3::bigint - $6::boolean::int)
        WHERE id = $1 AND state NOT IN ('finished', 'left')
          AND NOT ($6::boolean AND capture_head IS NOT NULL)
          AND ($3::bigint IS NULL OR NOT EXISTS (
                SELECT 1 FROM session_snapshots
                 WHERE project_id = $4 AND session_id = $5 AND sequence >= $3))`,
      [
        participantId,
        reason,
        sequence,
        room.project_id,
        wireId.participant(participantId),
        unannounced,
      ],
    );
  await withRoomLock(pool, room.id, by, record, keep);
}

/**
 * A refused manifest becomes `snapshot_refused` on the device's active participation. Only a JSON
 * object is a manifest upload at all (text or bytes sent to this route record nothing). One that
 * names another participation (a late upload of an older one of this device) records nothing; one
 * that names none (malformed, or `null` when the body was over the limit and never parsed) is the
 * device's current upload.
 */
async function recordSnapshotRefusal(
  pool: Pool,
  by: string | null,
  actor: DeviceActor,
  roomId: string,
  manifest: unknown,
  keep = false,
  unannounced = false,
) {
  if (manifest !== null && Object.getPrototypeOf(manifest) !== Object.prototype) return;
  const at = await roomParticipant(pool, actor, roomId).catch((cause: unknown) => {
    // Not "no such participant": answered 503, the upload is sent again and then recorded.
    if (databaseBusy(cause)) throw cause;
    return null;
  });
  if (at === null) return;
  const m = (manifest ?? {}) as { sessionId?: unknown; sequence?: unknown };
  if (typeof m.sessionId === "string" && m.sessionId !== wireId.participant(at.participant.id)) {
    return;
  }
  const sequence = Number.isSafeInteger(m.sequence) ? (m.sequence as number) : null;
  await recordRefusal(
    pool,
    by,
    at.room,
    at.participant.id,
    "snapshot_refused",
    sequence,
    keep,
    unannounced,
  );
}

/** Exclusive-create then rename into the room store; an existing blob must hash to its name. */
export async function storeBlob(
  dir: string,
  sha256: string,
  bytes: Buffer,
  take: () => (stored: boolean) => void,
): Promise<"written" | "reused"> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, sha256);
  try {
    // A re-upload counts as fresh for expiry (expire-cli.ts): touched before it is read, so
    // "reused" is never said of a file an expiry then removes.
    const now = new Date();
    await utimes(target, now, now);
    const existing = await readFile(target);
    if (createHash("sha256").update(existing).digest("hex") === sha256) return "reused";
    throw new Error("a stored blob does not hash to its own name");
  } catch (cause) {
    if ((cause as { code?: unknown }).code !== "ENOENT") throw cause;
  }
  // Only now: a blob that is already stored takes nothing, at the limit too.
  const settle = take();
  const temp = join(dir, `.tmp-${sha256}-${randomUUID()}`);
  let stored = false;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    await rename(temp, target);
    stored = true;
  } catch (cause) {
    await rm(temp, { force: true });
    throw cause;
  } finally {
    settle(stored);
  }
  return "written";
}

type Admitted = { admission: SnapshotAdmission; roomId: string; sessionId: string };

export interface SnapshotAdmission {
  readonly status: "accepted";
  readonly sequence: number;
  readonly manifestHash: string;
  readonly replayed: boolean;
}

/**
 * Admit one full saved-source manifest (PLAN §7.10, D3). One transaction under the room lock:
 * identity first (an exact retry replays its stored outcome and writes nothing), then the pins,
 * the participant's effective intent revision, the room-store blobs, the insert and the
 * `snapshot.accepted` event, which commit together or not at all.
 */
export async function admitSnapshot(
  pool: Pool,
  blobRoot: string,
  storage: Storage,
  actor: DeviceActor,
  selector: string,
  manifest: unknown,
): Promise<Admitted> {
  const schema = validateSnapshot(manifest);
  if (!schema.ok) {
    throw refuse("INVALID_INPUT", "SNAPSHOT_SCHEMA_INVALID", "not a valid snapshot manifest", [
      ...describeIssues(schema.issues, 5),
    ]);
  }
  const m = manifest as {
    projectId: string;
    sessionId: string;
    epochId: string;
    baseCommit: string;
    sequence: number;
    specRevision: number;
    intentRevision: number;
    manifestHash: string;
    files: { path: string; operation: string; sha256: string | null; size: number; mode: string }[];
    unsupported?: { path: string; reason: string }[];
  };
  try {
    assertCanonicalManifest(manifest as never);
  } catch {
    throw refuse("INVALID_INPUT", "SNAPSHOT_NOT_CANONICAL", "the manifest is not canonical");
  }
  // CC-021: a path reaches a teammate. Checked first, because the refusal below lists paths.
  // Deletions are exempt (a rename leaves one) on the client's word: the companion only emits one for a
  // base-commit path, the server holds no base tree to check, and this gate guards against accidents,
  // not a member who deliberately leaks (who can already split a value across fields).
  // A file the save goes without is named to teammates too.
  const unsent = m.unsupported?.map((u) => u.path) ?? [];
  const held = credentialInPaths([
    ...m.files.filter((f) => f.operation !== "delete").map((f) => f.path),
    ...unsent,
  ]);
  if (held !== undefined) {
    throw refuse(
      "INVALID_INPUT",
      "SNAPSHOT_PATH_REFUSED",
      `a file name under ${held.directory} holds a ${held.id} credential; rename it and save again`,
      ["CREDENTIAL_REFUSED", held.id, held.directory],
    );
  }
  // Re-checked here, not trusted from the companion: a participant can post a manifest directly.
  const excluded = [...m.files.map((f) => f.path), ...unsent].filter((p) =>
    isTransportExcludedPath(p),
  );
  if (excluded.length > 0) {
    throw refuse(
      "INVALID_INPUT",
      "SNAPSHOT_PATH_REFUSED",
      "source transport never carries .git, .env, credential, dependency or build-output paths",
      credentialInPaths(excluded) === undefined ? excluded.slice(0, 5) : [],
    );
  }
  const derived = manifestHash(manifest as never);
  if (m.manifestHash !== derived) {
    throw refuse(
      "INVALID_INPUT",
      "MANIFEST_HASH_MISMATCH",
      "manifestHash is not this manifest's hash",
    );
  }
  const overlayBytes = m.files.reduce((sum, f) => sum + (f.operation === "upsert" ? f.size : 0), 0);
  if (overlayBytes > MAX_OVERLAY_BYTES) {
    throw refuse("PAYLOAD_TOO_LARGE", "OVERLAY_TOO_LARGE", "the overlay exceeds 20 MiB");
  }

  const located = await roomParticipant(pool, actor, selector, true);
  // Before the room's lock, as counting can take a while; the bytes are taken under it, after
  // every other check, so an exact retry and a manifest refused for good never answer "full".
  const manifestBytes = onDisk(Buffer.byteLength(JSON.stringify(manifest)));
  const take = await storage.admit(located.room.pilot_project_id, manifestBytes);
  let settle: ((stored: boolean) => void) | undefined;
  const admit = async (db: PoolClient): Promise<Admitted> => {
    // The participant's row is not locked: whatever changes its state holds the room too, and a
    // lock here would park its heartbeats, receipts and acks on connections for the whole admission.
    const { participant, room } = await roomParticipant(db, actor, selector, true);
    const sessionId = wireId.participant(participant.id);
    if (m.projectId !== room.project_id) {
      throw refuse("INVALID_INPUT", "PROJECT_MISMATCH", "the manifest names another room");
    }
    if (m.sessionId !== sessionId) {
      throw refuse("INVALID_INPUT", "SESSION_MISMATCH", "the manifest names another participant");
    }
    const decided = await decideSequence(db, room.project_id, sessionId, m.sequence, derived);
    if (decided === "replay") {
      return {
        admission: {
          status: "accepted",
          sequence: m.sequence,
          manifestHash: derived,
          replayed: true,
        },
        roomId: room.id,
        sessionId,
      };
    }
    if (decided !== "new") {
      throw refuse("CONFLICT", decided.code, decided.detail);
    }
    if (ended(participant.state)) throw finishedRefusal();
    if (room.epoch_id === null || room.base_commit === null || room.spec_revision === null) {
      throw refuse(
        "CONFLICT",
        "ROOM_NOT_CONFIGURED",
        "this room pins no epoch and baseline (HD-B)",
      );
    }
    if (m.epochId !== room.epoch_id) {
      throw refuse("CONFLICT", "STALE_EPOCH", "the manifest's epoch is not the room's epoch");
    }
    if (m.baseCommit !== room.base_commit) {
      throw refuse("CONFLICT", "BASELINE_MISMATCH", "the manifest's baseline is not the room's");
    }
    if (m.specRevision !== room.spec_revision) {
      throw refuse(
        "CONFLICT",
        "STALE_SPEC_REVISION",
        `the room is at spec revision ${String(room.spec_revision)}`,
      );
    }
    const intent = await db.query<{ revision: number; spec_revision: number }>(
      "SELECT revision, spec_revision FROM collab_intents WHERE participant_id = $1",
      [participant.id],
    );
    const effective = intent.rows[0]?.revision;
    if (effective === undefined) {
      throw refuse(
        "CONFLICT",
        "NO_EFFECTIVE_INTENT",
        "declare an admitted intent before capturing",
      );
    }
    // The effective intent must itself be resolved against the room's revision. A manifest's
    // current spec number never upgrades an intent declared against an older one: after an
    // approval the participant is context_stale until it re-resolves (context, then change).
    const resolvedAgainst = intent.rows[0]?.spec_revision;
    if (resolvedAgainst !== room.spec_revision) {
      throw refuse(
        "CONFLICT",
        "STALE_CONTEXT",
        `your effective intent was resolved against spec revision ${String(resolvedAgainst)}; the room is at ${String(room.spec_revision)}. Read the context and re-declare with change before capturing`,
      );
    }
    if (m.intentRevision !== effective) {
      throw refuse(
        "CONFLICT",
        "STALE_INTENT_REVISION",
        `your effective intent revision is ${String(effective)}`,
      );
    }
    const dir = roomBlobDir(blobRoot, room.project_id);
    const delivered = captureDigest(m);
    const blobs = await verifyBlobs(manifest as never, dir);
    if (blobs.length > 0) {
      throw refuse(
        "INVALID_INPUT",
        blobs[0]?.code ?? "BLOB_MISSING",
        "a referenced blob is missing from the room store or does not match",
        blobs.slice(0, 5).map((b) => b.code),
      );
    }
    // Newly left out against the save before: a file that stays so is not said again.
    const before = await db.query<{ unsupported: { path: string; reason: string }[] | null }>(
      `SELECT manifest->'unsupported' AS unsupported FROM session_snapshots
        WHERE project_id = $1 AND session_id = $2 ORDER BY sequence DESC LIMIT 1`,
      [room.project_id, sessionId],
    );
    const already = new Set(before.rows[0]?.unsupported?.map((u) => `${u.reason} ${u.path}`));
    settle = take();
    await db.query(
      `INSERT INTO session_snapshots
         (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
          spec_revision, intent_revision, manifest, blobs_dir, capture_digest)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)`,
      [
        room.project_id,
        sessionId,
        String(m.sequence),
        derived,
        m.epochId,
        m.baseCommit,
        m.specRevision,
        m.intentRevision,
        JSON.stringify(manifest),
        dir,
        delivered,
      ],
    );
    // An older manifest admitted late (a pending upload re-sent) never clears a newer refusal; one
    // that is the companion's reported head proves the participant delivered, whatever its number.
    await db.query(
      `UPDATE collab_participants SET capture_blocked = NULL, capture_blocked_sequence = NULL
        WHERE id = $1 AND capture_blocked IN ${SERVER_BLOCKS}
          AND (capture_blocked_sequence IS NULL OR capture_blocked_sequence < $2
               OR capture_head = $3)`,
      [participant.id, String(m.sequence), delivered],
    );
    await appendEvent(db, room.id, {
      type: "snapshot.accepted",
      audience: { kind: "all" },
      subjectRef: `participant:${sessionId}`,
      revision: toSeq(room.revision),
      summary: "A participant's saved source was admitted",
      payload: { participantId: sessionId, sequence: m.sequence, manifestHash: derived },
    });
    await sayLeftOut(
      db,
      room.id,
      participant.id,
      toSeq(room.revision),
      (m.unsupported ?? []).filter(
        (u) => u.reason !== "binary" && !already.has(`${u.reason} ${u.path}`),
      ),
    );
    return {
      admission: {
        status: "accepted",
        sequence: m.sequence,
        manifestHash: derived,
        replayed: false,
      },
      roomId: room.id,
      sessionId,
    };
  };
  let stored = false;
  try {
    const admitted = await withRoomLock(pool, located.room.id, actor.userId, admit);
    stored = true;
    return admitted;
  } finally {
    settle?.(stored);
  }
}

export interface CollabTransportDeps {
  readonly pool: Pool;
  readonly blobRoot: string;
  readonly storage: Storage;
  readonly verification?: CollabVerification | undefined;
  readonly conflicts?: CollabConflicts | undefined;
}

export function registerCollabTransport(app: FastifyInstance, deps: CollabTransportDeps): void {
  const { pool, blobRoot, storage } = deps;
  /**
   * The heartbeat of each participant whose stated block waits for its room with `keep`, holding
   * the newest block stated since. One per participant, so a flood of them does not grow the line;
   * every other heartbeat stays refusable.
   * ponytail: per process, like the room lines themselves.
   */
  const statedBlocks = new Map<string, { wanted: string; order: number | null }>();
  void app.register(async (scope: FastifyInstance) => {
    // Raw bytes for blob uploads, in this encapsulated scope only.
    scope.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer" },
      (_req, body, done) => {
        done(null, body);
      },
    );

    scope.put<{ Params: { roomId: string; sha256: string } }>(
      "/rooms/:roomId/blobs/:sha256",
      { bodyLimit: MAX_BLOB_BYTES },
      async (req, reply) => {
        const actor = await requireDevice(pool, req);
        const { roomId, sha256 } = req.params;
        if (!SHA256.test(sha256)) throw invalid("the blob name must be a lowercase hex sha256");
        const body: unknown = req.body;
        if (!Buffer.isBuffer(body)) throw invalid("a blob is an application/octet-stream body");
        const { participant, room } = await roomParticipant(pool, actor, roomId, true);
        if (ended(participant.state)) throw finishedRefusal();
        if (createHash("sha256").update(body).digest("hex") !== sha256) {
          await recordRefusal(pool, actor.userId, room, participant.id, "blob_refused");
          throw refuse(
            "INVALID_INPUT",
            "BLOB_DIGEST_MISMATCH",
            "the bytes do not hash to the blob name",
          );
        }
        // R12, defence in depth behind the companion's capture gate: never store a credential.
        const credential = findCredentials(body).find((f) => f.block);
        if (credential !== undefined) {
          await recordRefusal(pool, actor.userId, room, participant.id, "blob_refused");
          // A finding in the NUL-free (UTF-16/32) view has no line: say so, never "line 0".
          const line = credential.line === null ? [] : [`line ${String(credential.line)}`];
          throw refuse(
            "INVALID_INPUT",
            "BLOB_CREDENTIAL_REFUSED",
            `the bytes hold a ${credential.id} credential ${line.length === 0 ? "(line unknown)" : `at ${line.join("")}`}`,
            [credential.id, ...line],
          );
        }
        const take = await storage.admit(room.pilot_project_id, onDisk(body.length));
        const stored = await storeBlob(
          roomBlobDir(blobRoot, room.project_id),
          sha256,
          body,
          take,
        ).catch(async (cause: unknown) => {
          // The save is sent again; until it arrives this room must not pass on the older one.
          if (cause instanceof StorageFull) {
            const id = participant.id;
            await recordRefusal(pool, actor.userId, room, id, "blob_refused", null, false, true);
          }
          throw cause;
        });
        return reply.code(200).send({ ok: true, data: { sha256, size: body.length, stored } });
      },
    );

    scope.post<{ Params: { roomId: string } }>(
      "/rooms/:roomId/snapshots",
      {
        bodyLimit: MAX_MANIFEST_BODY,
        // Over the body limit Fastify refuses before the handler; an older companion that does not
        // measure its manifest is still recorded. Every other pre-handler refusal (media type,
        // unparseable JSON, no credential) says nothing about the source and records nothing.
        onError: async (req, _reply, error) => {
          if (error.code !== "FST_ERR_CTP_BODY_TOO_LARGE") return;
          const actor = await requireDevice(pool, req).catch(() => null);
          // Never refused and never timed out: the answer is already 413, so nothing would make
          // this record again, and without it the room could pass on older work. It waits on the
          // member's own places like any other work of theirs.
          if (actor !== null) {
            await recordSnapshotRefusal(
              pool,
              actor.userId,
              actor,
              req.params.roomId,
              null,
              true,
            ).catch((err: unknown) => {
              // Fastify drops what this hook throws, and the answer is 413 whatever happens.
              req.log.error({ err }, "an oversized manifest was not recorded");
            });
          }
        },
      },
      async (req, reply) => {
        const actor = await requireDevice(pool, req);
        const admitted = await admitSnapshot(
          pool,
          blobRoot,
          storage,
          actor,
          req.params.roomId,
          req.body,
        ).catch(async (cause: unknown) => {
          if (
            cause instanceof PilotError &&
            RECORDED_SNAPSHOT_REFUSALS.has(cause.details[0] ?? "")
          ) {
            await recordSnapshotRefusal(pool, actor.userId, actor, req.params.roomId, req.body);
          }
          if (cause instanceof StorageFull) {
            const [by, at] = [actor.userId, req.params.roomId];
            await recordSnapshotRefusal(pool, by, actor, at, req.body, false, true);
          }
          throw cause;
        });
        if (!admitted.admission.replayed) {
          deps.verification?.admitted(admitted.roomId);
          deps.conflicts?.admitted(admitted.roomId);
        }
        return reply.code(200).send({ ok: true, data: admitted.admission });
      },
    );

    // Reconciliation: the participant's latest admitted snapshot and the room pins the next
    // capture must carry, all read in one snapshot.
    scope.get<{ Params: { roomId: string } }>(
      "/rooms/:roomId/snapshots/latest",
      async (req, reply) => {
        const actor = await requireDevice(pool, req);
        const data = await inSnapshot(pool, async (db) => {
          const { participant, room } = await roomParticipant(db, actor, req.params.roomId, true);
          const sessionId = wireId.participant(participant.id);
          const latest = await db.query<{ sequence: string; manifest_hash: string }>(
            `SELECT sequence::text, manifest_hash FROM session_snapshots
            WHERE project_id = $1 AND session_id = $2 ORDER BY session_snapshots.sequence DESC LIMIT 1`,
            [room.project_id, sessionId],
          );
          const intent = await db.query<{ revision: number; spec_revision: number }>(
            "SELECT revision, spec_revision FROM collab_intents WHERE participant_id = $1",
            [participant.id],
          );
          const row = latest.rows[0];
          return {
            projectId: room.project_id,
            sessionId,
            participantState: participant.state,
            sequence: row === undefined ? null : toSeq(row.sequence),
            manifestHash: row?.manifest_hash ?? null,
            epochId: room.epoch_id,
            baseCommit: room.base_commit,
            specRevision: room.spec_revision ?? 0,
            intentRevision: intent.rows[0]?.revision ?? 0,
            // The revision the effective intent was resolved against: what a capture declares.
            intentSpecRevision: intent.rows[0]?.spec_revision ?? null,
          };
        });
        return reply.code(200).send({ ok: true, data });
      },
    );

    // Presence: the server's own clock at receipt. Not proof that anything is running.
    // ponytail: no per-device rate limit (PLAN §8.3 says 60/min); add one if heartbeats are abused.
    scope.post("/participants/heartbeat", async (req, reply) => {
      const actor = await requireDevice(pool, req);
      const body: unknown = req.body;
      const shape = validateDef("Heartbeat", body);
      if (!shape.ok) throw invalid("not a valid heartbeat", describeIssues(shape.issues, 5));
      const beat = body as {
        projectId: string;
        sessionId: string;
        captureBlocked?: string;
        captureHead?: string;
        captureOrder?: number;
      };
      const { participant, room } = await roomParticipant(pool, actor, beat.projectId, true);
      if (beat.sessionId !== wireId.participant(participant.id)) {
        throw notFound("no such participant in a room of this project");
      }
      if (ended(participant.state)) throw finishedRefusal();
      // The state is re-checked in the write: a release or leave can commit after the read above.
      // The reported head is restated like presence (a heartbeat without it clears it); selection
      // compares it with the latest admitted snapshot each time it runs, so it needs no lock.
      // A numbered heartbeat that is not newer than the stored one was overtaken (or replayed):
      // it counts as presence, but its head and block are stale and ignored. `prior` locks the
      // row so that judgement and the write are one.
      const order = beat.captureOrder ?? null;
      const res = await pool.query<{
        observed_at: Date;
        capture_blocked: string | null;
        snapshot_digest: string | null;
        capture_order: string | null;
        current: boolean;
        previous_head: string | null;
      }>(
        `WITH prior AS (
           SELECT id, $5::bigint IS NULL OR capture_order IS NULL OR $5::bigint > capture_order
                  AS current, capture_head AS previous_head
             FROM collab_participants WHERE id = $1 FOR UPDATE)
         UPDATE collab_participants p
            SET last_heartbeat_at = now(),
                capture_head = CASE WHEN prior.current THEN $2 ELSE p.capture_head END,
                capture_order = GREATEST(p.capture_order, $5::bigint)
           FROM prior
          WHERE p.id = prior.id AND p.state NOT IN ('finished', 'left')
         RETURNING last_heartbeat_at AS observed_at, capture_blocked, capture_order, prior.current,
                   prior.previous_head,
                   (SELECT s.capture_digest FROM session_snapshots s
                     WHERE s.project_id = $3 AND s.session_id = $4
                     ORDER BY s.sequence DESC LIMIT 1) AS snapshot_digest`,
        [participant.id, beat.captureHead ?? null, room.project_id, beat.sessionId, order],
      );
      const row = res.rows[0];
      if (row === undefined) throw finishedRefusal();
      // Every heartbeat restates whether the latest capture was refused; one without the field (an
      // older companion, or a capture that reached the server) clears it, except a refused upload
      // the server recorded itself, which no heartbeat clears. A restated server code is set only
      // over no block (an older admission cleared the server's record of a refusal it could not
      // order). Only a CHANGE takes the room lock, as it changes which snapshot selection may use;
      // its state guard refuses a participant that ended while it waited.
      // A server block read here may be about to go: an admission in flight clears it and does not
      // lock this row. So a heartbeat that STATES a block over a server code is decided under the
      // room lock, after that admission, whether its code is new, different or the same; the
      // write keeps a server block that still stands. One that states none writes nothing either way.
      // A block lost to a busy room would let older work count, so the first one waiting for a
      // participant is never refused or timed out, client or no client, and it writes the newest
      // block stated by the time it has the room: a newer heartbeat told to come back loses nothing.
      const wanted = beat.captureBlocked ?? null;
      let held = row.capture_blocked;
      const restatesServerCode = SERVER_CODES.has(wanted ?? "");
      const overServerBlock = wanted !== null && SERVER_CODES.has(held ?? "");
      const change =
        wanted !== held && !SERVER_CODES.has(held ?? "") && (held === null || !restatesServerCode);
      if (row.current && (overServerBlock || change)) {
        let slot = statedBlocks.get(participant.id);
        const keep = wanted !== null && slot === undefined;
        if (wanted !== null) {
          if (slot === undefined) statedBlocks.set(participant.id, (slot = { wanted, order }));
          else if (order === null || order > (slot.order ?? 0))
            Object.assign(slot, { wanted, order });
        }
        const write = (db: PoolClient) => {
          const said = keep && slot !== undefined ? slot : { wanted, order };
          // Read once: a heartbeat after this one waits in its own right.
          if (keep) statedBlocks.delete(participant.id);
          return db.query<{ capture_blocked: string | null }>(
            `UPDATE collab_participants
                SET capture_blocked = CASE WHEN capture_blocked IN ${SERVER_BLOCKS}
                                             OR (capture_blocked IS NOT NULL AND $3)
                                           THEN capture_blocked ELSE $2 END
              WHERE id = $1 AND state NOT IN ('finished', 'left')
                -- A newer heartbeat may have arrived while this one waited for the room.
                AND ($4::bigint IS NULL OR capture_order = $4::bigint)
             RETURNING capture_blocked`,
            [participant.id, said.wanted, SERVER_CODES.has(said.wanted ?? ""), said.order],
          );
        };
        const set = await withRoomLock(pool, room.id, actor.userId, write, keep).finally(() => {
          // It never got as far as the write (the database failed).
          if (keep && statedBlocks.get(participant.id) === slot)
            statedBlocks.delete(participant.id);
        });
        // No row: overtaken (the held block stands), or ended meanwhile.
        if (set.rows[0] !== undefined) held = set.rows[0].capture_blocked;
        else {
          const still = await pool.query(
            "SELECT 1 FROM collab_participants WHERE id = $1 AND state NOT IN ('finished', 'left')",
            [participant.id],
          );
          if (still.rowCount === 0) throw finishedRefusal();
        }
      }
      // A companion announcing a capture it is about to upload: the admission pokes, and if none
      // comes the next heartbeat (the same head) does. Verifying now would only prepare an
      // incomplete candidate for every save. status and finish select when read, not from this.
      const head = beat.captureHead ?? null;
      const announcement =
        row.current &&
        head !== null &&
        head !== row.previous_head &&
        head !== row.snapshot_digest &&
        held === row.capture_blocked;
      if (!announcement) deps.verification?.poke(room.id, "heartbeat");
      // Only a companion that says it reads them: whether its head and block were ignored, and the
      // number it must then get past.
      const features = String(req.headers["cocurrent-features"] ?? "")
        .split(",")
        .map((f) => f.trim());
      const announced = features.includes("capture-order");
      return reply.code(200).send({
        ok: true,
        data: {
          observedAt: row.observed_at.toISOString(),
          presence: "observed",
          meaning: "the server received this heartbeat; it does not show that an agent is running",
          // The block the server holds now, so a companion can see one it does not (a refusal
          // the server recorded for an upload whose source the person has since undone).
          ...(held !== null && { captureBlocked: held }),
          // The digest of the latest admitted snapshot, for the companion to compare with its head.
          snapshotDigest: row.snapshot_digest,
          ...(announced &&
            row.capture_order !== null && { captureOrder: Number(row.capture_order) }),
          ...(announced && !row.current && { captureIgnored: true }),
          // A save may name files it goes without (Snapshot `unsupported`). An older server
          // says nothing, and is then sent no such save.
          ...(features.includes("partial-saves") && { partialSaves: true }),
        },
      });
    });

    // Event replay for the companion: the tested page algorithm with audience filtering.
    scope.get<{ Params: { roomId: string }; Querystring: { after?: string; limit?: string } }>(
      "/rooms/:roomId/events",
      async (req, reply) => {
        const actor = await requireDevice(pool, req);
        const after = Number(req.query.after ?? "0");
        const limit = Number(req.query.limit ?? String(MAX_EVENT_PAGE));
        if (!Number.isSafeInteger(after) || after < 0) throw invalid("after must be a cursor");
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENT_PAGE) {
          throw invalid(`limit must be 1..${String(MAX_EVENT_PAGE)}`);
        }
        const page = await inSnapshot(pool, async (db) => {
          const { participant, room } = await roomParticipant(db, actor, req.params.roomId);
          const read = await readEventPage(db, {
            roomId: room.id,
            reader: { participantId: participant.id, isLead: false },
            after,
            limit,
          });
          const wire: WireEventPage = {
            items: read.items.map((e) => ({
              protocolVersion: "0.2.0",
              projectId: room.project_id,
              sequence: e.seq,
              type: e.type as WireEventPage["items"][number]["type"],
              subjectId: e.subjectRef.slice(e.subjectRef.indexOf(":") + 1),
              revision: e.revision,
              createdAt: e.createdAt,
              summary: e.summary,
            })),
            nextCursor: read.nextCursor,
            resetRequired: read.resetRequired,
            afterSeq: read.afterSeq,
            headSequence: read.headSequence,
            hasMore: read.hasMore,
          };
          return wire;
        });
        const checked = validateDef("EventPage", page);
        if (!checked.ok) throw new PilotError("INTERNAL", "an event page failed its own contract");
        return reply.code(200).send({ ok: true, data: page });
      },
    );

    // Transport receipt: monotone, never beyond the room head, never read for session delivery.
    scope.post<{ Params: { roomId: string } }>("/rooms/:roomId/receipts", async (req, reply) => {
      const actor = await requireDevice(pool, req);
      const through = (req.body as { throughSeq?: unknown } | null)?.throughSeq;
      if (typeof through !== "number" || !Number.isSafeInteger(through) || through < 0) {
        throw invalid("throughSeq must be a non-negative integer");
      }
      const { participant, room } = await roomParticipant(pool, actor, req.params.roomId);
      if (through > toSeq(room.last_event_seq)) {
        throw invalid("throughSeq is beyond the room's event head");
      }
      const res = await pool.query<{ through_seq: string }>(
        `INSERT INTO collab_transport_receipts (participant_id, through_seq) VALUES ($1, $2)
         ON CONFLICT (participant_id) DO UPDATE
           SET through_seq = GREATEST(collab_transport_receipts.through_seq, EXCLUDED.through_seq),
               recorded_at = CASE WHEN EXCLUDED.through_seq > collab_transport_receipts.through_seq
                                  THEN now() ELSE collab_transport_receipts.recorded_at END
         RETURNING through_seq::text`,
        [participant.id, String(through)],
      );
      return reply.code(200).send({
        ok: true,
        data: {
          throughSeq: toSeq(res.rows[0]?.through_seq),
          meaning: "the companion holds events through throughSeq; no session has been shown them",
        },
      });
    });
  });
}
