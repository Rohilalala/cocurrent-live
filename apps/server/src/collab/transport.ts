import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  assertCanonicalManifest,
  describeIssues,
  findCredentials,
  isTransportExcludedPath,
  manifestHash,
  validateDef,
  validateSnapshot,
  type EventPage as WireEventPage,
} from "@cocurrent/contracts";
import { decideSequence, verifyBlobs } from "../demo-runtime.js";
import { requireDevice, type DeviceActor } from "../pilot/auth.js";
import { PilotError, invalid, notFound } from "../pilot/errors.js";
import { appendEvent, readEventPage } from "./events.js";
import {
  ROOM_COLUMNS,
  inSnapshot,
  wireId,
  type ParticipantRow,
  type RoomRow,
} from "./participants.js";
import { toSeq, withRoomLock } from "./rooms.js";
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
const MAX_MANIFEST_BODY = 1_048_576;
const MAX_EVENT_PAGE = 200;
const SHA256 = /^[a-f0-9]{64}$/;
/** The protocol's registry id; a room selector outside it (a NUL byte, say) never reaches SQL. */
const ROOM_SELECTOR = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;

/** A refusal with a stable machine-readable reason as its first detail. */
const refuse = (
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
async function roomParticipant(
  db: { query: Pool["query"] },
  actor: DeviceActor,
  selector: string,
  lock = false,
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
      LIMIT 1${lock ? " FOR UPDATE OF p" : ""}`,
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

const finishedRefusal = () =>
  refuse(
    "CONFLICT",
    "PARTICIPANT_FINISHED",
    "this participant finished or left; its retained contribution is fixed and no later source is admitted",
  );
const ended = (state: string) => state === "finished" || state === "left";

/**
 * Owner decision: a refused upload is recorded as the participant's capture block by the server
 * itself, under the room lock and the same state guard as the heartbeat. Only a later admitted
 * snapshot clears these two reasons; a heartbeat never sets or clears them.
 */
const SERVER_BLOCKS = "('blob_refused', 'snapshot_refused')";
const RECORDED_SNAPSHOT_REFUSALS = new Set([
  "SNAPSHOT_SCHEMA_INVALID",
  "SNAPSHOT_NOT_CANONICAL",
  "SNAPSHOT_PATH_REFUSED",
  "MANIFEST_HASH_MISMATCH",
  "OVERLAY_TOO_LARGE",
  "BLOB_MISSING",
]);
async function recordRefusal(pool: Pool, roomId: string, participantId: string, reason: string) {
  await withRoomLock(pool, roomId, (db) =>
    db.query(
      `UPDATE collab_participants SET capture_blocked = $2
        WHERE id = $1 AND state NOT IN ('finished', 'left')`,
      [participantId, reason],
    ),
  );
}

/** Exclusive-create then rename into the room store; an existing blob must hash to its name. */
async function storeBlob(
  dir: string,
  sha256: string,
  bytes: Buffer,
): Promise<"written" | "reused"> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, sha256);
  try {
    const existing = await readFile(target);
    if (createHash("sha256").update(existing).digest("hex") === sha256) return "reused";
    throw new Error("a stored blob does not hash to its own name");
  } catch (cause) {
    if ((cause as { code?: unknown }).code !== "ENOENT") throw cause;
  }
  const temp = join(dir, `.tmp-${sha256}-${randomUUID()}`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, target);
  } catch (cause) {
    await rm(temp, { force: true });
    throw cause;
  }
  return "written";
}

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
  actor: DeviceActor,
  selector: string,
  manifest: unknown,
): Promise<{ admission: SnapshotAdmission; roomId: string; sessionId: string }> {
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
    files: { path: string; operation: string; sha256: string | null; size: number }[];
  };
  try {
    assertCanonicalManifest(manifest as never);
  } catch {
    throw refuse("INVALID_INPUT", "SNAPSHOT_NOT_CANONICAL", "the manifest is not canonical");
  }
  // Re-checked here, not trusted from the companion: a participant can post a manifest directly.
  const excluded = m.files.map((f) => f.path).filter((p) => isTransportExcludedPath(p));
  if (excluded.length > 0) {
    throw refuse(
      "INVALID_INPUT",
      "SNAPSHOT_PATH_REFUSED",
      "source transport never carries .git, .env, credential, dependency or build-output paths",
      excluded.slice(0, 5),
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

  const located = await roomParticipant(pool, actor, selector, false, true);
  return withRoomLock(pool, located.room.id, async (db) => {
    const { participant, room } = await roomParticipant(db, actor, selector, true, true);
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
    const blobs = await verifyBlobs(manifest as never, dir);
    if (blobs.length > 0) {
      throw refuse(
        "INVALID_INPUT",
        blobs[0]?.code ?? "BLOB_MISSING",
        "a referenced blob is missing from the room store or does not match",
        blobs.slice(0, 5).map((b) => b.code),
      );
    }
    await db.query(
      `INSERT INTO session_snapshots
         (project_id, session_id, sequence, manifest_hash, epoch_id, base_commit,
          spec_revision, intent_revision, manifest, blobs_dir)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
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
      ],
    );
    await db.query(
      `UPDATE collab_participants SET capture_blocked = NULL
        WHERE id = $1 AND capture_blocked IN ${SERVER_BLOCKS}`,
      [participant.id],
    );
    await appendEvent(db, room.id, {
      type: "snapshot.accepted",
      audience: { kind: "all" },
      subjectRef: `participant:${sessionId}`,
      revision: toSeq(room.revision),
      summary: "A participant's saved source was admitted",
      payload: { participantId: sessionId, sequence: m.sequence, manifestHash: derived },
    });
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
  });
}

export interface CollabTransportDeps {
  readonly pool: Pool;
  readonly blobRoot: string;
  readonly verification?: CollabVerification | undefined;
}

export function registerCollabTransport(app: FastifyInstance, deps: CollabTransportDeps): void {
  const { pool, blobRoot } = deps;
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
        const { participant, room } = await roomParticipant(pool, actor, roomId, false, true);
        if (ended(participant.state)) throw finishedRefusal();
        if (createHash("sha256").update(body).digest("hex") !== sha256) {
          await recordRefusal(pool, room.id, participant.id, "blob_refused");
          throw refuse(
            "INVALID_INPUT",
            "BLOB_DIGEST_MISMATCH",
            "the bytes do not hash to the blob name",
          );
        }
        // R12, defence in depth behind the companion's capture gate: never store a credential.
        const credential = findCredentials(body).find((f) => f.block);
        if (credential !== undefined) {
          await recordRefusal(pool, room.id, participant.id, "blob_refused");
          throw refuse(
            "INVALID_INPUT",
            "BLOB_CREDENTIAL_REFUSED",
            `the bytes hold a ${credential.id} credential at line ${String(credential.line)}`,
            [credential.id, `line ${String(credential.line)}`],
          );
        }
        const stored = await storeBlob(roomBlobDir(blobRoot, room.project_id), sha256, body);
        return reply.code(200).send({ ok: true, data: { sha256, size: body.length, stored } });
      },
    );

    scope.post<{ Params: { roomId: string } }>(
      "/rooms/:roomId/snapshots",
      { bodyLimit: MAX_MANIFEST_BODY },
      async (req, reply) => {
        const actor = await requireDevice(pool, req);
        const admitted = await admitSnapshot(
          pool,
          blobRoot,
          actor,
          req.params.roomId,
          req.body,
        ).catch(async (cause: unknown) => {
          if (
            cause instanceof PilotError &&
            RECORDED_SNAPSHOT_REFUSALS.has(cause.details[0] ?? "")
          ) {
            const at = await roomParticipant(pool, actor, req.params.roomId).catch(() => null);
            if (at !== null)
              await recordRefusal(pool, at.room.id, at.participant.id, "snapshot_refused");
          }
          throw cause;
        });
        if (!admitted.admission.replayed) {
          deps.verification?.admitted(
            admitted.roomId,
            admitted.sessionId,
            admitted.admission.sequence,
          );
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
          const { participant, room } = await roomParticipant(
            db,
            actor,
            req.params.roomId,
            false,
            true,
          );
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
      const beat = body as { projectId: string; sessionId: string; captureBlocked?: string };
      const { participant, room } = await roomParticipant(pool, actor, beat.projectId, false, true);
      if (beat.sessionId !== wireId.participant(participant.id)) {
        throw notFound("no such participant in a room of this project");
      }
      if (ended(participant.state)) throw finishedRefusal();
      // The state is re-checked in the write: a release or leave can commit after the read above.
      // Every heartbeat restates whether the latest capture was refused; one without the field (an
      // older companion, or a capture that reached the server) clears it, except a refused upload
      // the server recorded itself. Under the room lock, as it changes which snapshot selection
      // may use; the state guard refuses a participant that ended, even while this waited.
      const res = await withRoomLock(pool, room.id, (db) =>
        db.query<{ observed_at: Date }>(
          `UPDATE collab_participants SET last_heartbeat_at = now(),
                  capture_blocked = CASE WHEN capture_blocked IN ${SERVER_BLOCKS}
                                           OR $2 IN ${SERVER_BLOCKS} THEN capture_blocked ELSE $2 END
            WHERE id = $1 AND state NOT IN ('finished', 'left')
           RETURNING last_heartbeat_at AS observed_at`,
          [participant.id, beat.captureBlocked ?? null],
        ),
      );
      if (res.rows[0] === undefined) throw finishedRefusal();
      deps.verification?.poke(room.id, "heartbeat");
      return reply.code(200).send({
        ok: true,
        data: {
          observedAt: res.rows[0]?.observed_at.toISOString(),
          presence: "observed",
          meaning: "the server received this heartbeat; it does not show that an agent is running",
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
