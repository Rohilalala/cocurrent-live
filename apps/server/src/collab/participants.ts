import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Binding, DataProjectInspect, DataProjectJoin } from "@cocurrent/contracts";
import type { ErrorCode } from "../errors.js";
import type { DeviceActor } from "../pilot/auth.js";
import { appendEvent } from "./events.js";
import { runLedgered } from "./ledger.js";
import { toSeq, withRoomLock } from "./rooms.js";
import { rollback } from "../pool.js";

/**
 * Participants: one device's binding to one room (docs/mcp-collaboration/PLAN.md §5, §8.2).
 *
 * Identity is resolved from the authenticated device and its current membership on every call;
 * selectors in a request are only compared with that identity, never trusted. Registry-shaped
 * identifiers are prefixed text (`ws.` room, `pt.` participant, `dev.` device, `mem.` member)
 * because a bare UUID may begin with a digit and fail the registry pattern.
 */

type Queryable = { query: Pool["query"] };

export class CollabRefusal extends Error {
  readonly code: ErrorCode;
  readonly details: readonly string[];
  constructor(code: ErrorCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "CollabRefusal";
    this.code = code;
    this.details = details;
  }
}

/**
 * Who may join a room is an open human decision (HD-B). A policy answers for a NEW participant
 * only; an existing binding is always returned. Production registers JOIN_POLICY_UNDECIDED, so the
 * production join path stays closed until the decision exists.
 */
export type JoinDecision = "allow" | "deny" | "undecided";
export type JoinPolicy = (request: {
  readonly actor: DeviceActor;
  readonly roomId: string;
  /** The join's own transaction: a policy that reads must use it, not a second connection. */
  readonly db?: PoolClient;
}) => Promise<JoinDecision>;

export const JOIN_POLICY_UNDECIDED: JoinPolicy = async () => "undecided";

/** Advisory namespace serializing one device's joins across rooms (ledger is 0x0c0d). */
export const DEVICE_LOCK_NAMESPACE = 0x0c0e;

/** Stable signed 32-bit lock key for one device. */
export function deviceLockKey(deviceId: string): number {
  return createHash("sha256").update(`device:${deviceId}`, "utf8").digest().readInt32BE(0);
}

export const wireId = {
  participant: (id: string): string => `pt.${id}`,
  device: (id: string): string => `dev.${id}`,
  member: (id: string): string => `mem.${id}`,
  claim: (id: string): string => `cl.${id}`,
  lease: (id: string): string => `ls.${id}`,
  request: (id: string): string => `ir.${id}`,
  handoff: (id: string): string => `ho.${id}`,
};

export interface RoomRow {
  readonly id: string;
  /** The room's registry id, `ws.<uuid>`. */
  readonly project_id: string;
  readonly pilot_project_id: string;
  readonly title: string;
  readonly state: string;
  readonly revision: string;
  readonly last_event_seq: string;
  readonly spec_revision: number | null;
  /** M4 pins (HD-B: set only by labelled fixtures). All three are null or all set. */
  readonly epoch_id: string | null;
  readonly base_commit: string | null;
  readonly profile_id: string | null;
}

export interface ParticipantRow {
  readonly id: string;
  readonly room_id: string;
  readonly device_id: string;
  readonly member_id: string;
  readonly state: string;
}

export const ROOM_COLUMNS =
  "r.id, r.project_id, r.pilot_project_id, r.title, r.state, r.revision, r.last_event_seq, r.spec_revision, r.epoch_id, r.base_commit, r.profile_id";

/** The same answer for an absent room and one in another project, so nothing can be probed. */
const noSuchRoom = (): CollabRefusal => new CollabRefusal("NOT_FOUND", "no such room");
const notAParticipant = (): CollabRefusal =>
  new CollabRefusal("NOT_FOUND", "no such participant in a room of this project");

/** The device's active (not finished or left) participant, with its room. */
export async function activeParticipant(
  db: Queryable,
  actor: Pick<DeviceActor, "deviceId" | "projectId">,
): Promise<{ participant: ParticipantRow; room: RoomRow } | null> {
  const res = await db.query<
    { participant_id: string; participant_state: string; participant_member_id: string } & RoomRow
  >(
    `SELECT p.id AS participant_id, p.state AS participant_state,
            p.member_id AS participant_member_id, ${ROOM_COLUMNS}
       FROM collab_participants p JOIN collab_rooms r ON r.id = p.room_id
      WHERE p.device_id = $1 AND p.state NOT IN ('finished', 'left')
        AND r.pilot_project_id = $2`,
    [actor.deviceId, actor.projectId],
  );
  const row = res.rows[0];
  if (row === undefined) return null;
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

export interface Selectors {
  readonly projectId: string | null;
  readonly sessionId: string | null;
}

/**
 * Resolve the caller's participant and room. A selector that disagrees with the identity the
 * server resolved answers NOT_FOUND, exactly like a participant that does not exist.
 */
export async function resolveParticipant(
  db: Queryable,
  actor: DeviceActor,
  selectors: Selectors,
): Promise<{ participant: ParticipantRow; room: RoomRow }> {
  const found = await activeParticipant(db, actor);
  if (found === null) throw notAParticipant();
  if (selectors.projectId !== null && selectors.projectId !== found.room.project_id) {
    throw notAParticipant();
  }
  if (
    selectors.sessionId !== null &&
    selectors.sessionId !== wireId.participant(found.participant.id)
  ) {
    throw notAParticipant();
  }
  return found;
}

/** The registry Binding for one participant, read in the caller's transaction. */
export async function bindingOf(
  db: Queryable,
  participant: ParticipantRow,
  room: RoomRow,
): Promise<Binding> {
  const intent = await db.query<{ revision: number; spec_revision: number }>(
    "SELECT revision, spec_revision FROM collab_intents WHERE participant_id = $1",
    [participant.id],
  );
  // HD-A: the designated lead is whatever the lead row says; with no row there is no lead.
  const lead = await db.query<{ id: string }>(
    `SELECT m.id FROM collab_project_leads l
       JOIN pilot_memberships m ON m.project_id = l.pilot_project_id AND m.user_id = l.lead_user_id
      WHERE l.pilot_project_id = $1`,
    [room.pilot_project_id],
  );
  const effective = intent.rows[0];
  const state: Binding["state"] =
    participant.state === "finished"
      ? "agent_done"
      : participant.state === "paused"
        ? "paused"
        : effective === undefined
          ? "ready"
          : effective.spec_revision !== room.spec_revision
            ? "context_stale"
            : "active";
  return {
    projectId: room.project_id,
    sessionId: wireId.participant(participant.id),
    deviceId: wireId.device(participant.device_id),
    // Opaque worktree identity is generated by the companion (M4); none exists yet.
    worktreeId: null,
    leadMemberId: lead.rows[0] === undefined ? null : wireId.member(lead.rows[0].id),
    // Epoch, baseline and profile pins are room configuration (HD-B): labelled fixtures only.
    epochId: room.epoch_id,
    state,
    specRevision: room.spec_revision ?? 0,
    intentRevision: effective?.revision ?? 0,
    setupState: room.epoch_id === null ? "setup_required" : "ready",
    configurationRevision: room.epoch_id === null ? 0 : 1,
  };
}

export async function freshRoom(db: Queryable, roomId: string): Promise<RoomRow> {
  const res = await db.query<RoomRow>(
    `SELECT ${ROOM_COLUMNS} FROM collab_rooms r WHERE r.id = $1`,
    [roomId],
  );
  const room = res.rows[0];
  if (room === undefined) throw noSuchRoom();
  return room;
}

export interface OperationInput {
  readonly protocolVersion: string;
  readonly requestId: string;
  readonly projectId: string | null;
  readonly sessionId: string | null;
  readonly args: Record<string, unknown>;
}

export interface OperationOutcome<T> {
  readonly data: T;
  /** The room revision the answer was read at (0 when no room is involved). */
  readonly revision: number;
}

/**
 * Join a room (project.join). One transaction: room row, then the ledger key, then this device's
 * advisory lock, so two joins by one device into two rooms are serialized and the loser sees the
 * winner's committed participant. An existing binding is returned unchanged; a device active in
 * another room gets CONFLICT naming it; a new join needs the join policy's answer.
 */
export async function joinRoom(
  pool: Pool,
  joinPolicy: JoinPolicy,
  actor: DeviceActor,
  input: OperationInput,
): Promise<OperationOutcome<DataProjectJoin>> {
  const selector = input.args.projectId as string;
  if (input.projectId !== null && input.projectId !== selector) throw noSuchRoom();
  const res = await pool.query<{ id: string }>(
    "SELECT id FROM collab_rooms WHERE project_id = $1 AND pilot_project_id = $2",
    [selector, actor.projectId],
  );
  const roomId = res.rows[0]?.id;
  if (roomId === undefined) throw noSuchRoom();

  return withRoomLock(pool, roomId, actor.userId, async (db) => {
    const { replayed, response } = await runLedgered(
      db,
      {
        actorDeviceId: actor.deviceId,
        operation: "project.join",
        requestId: input.requestId,
        roomId,
      },
      input,
      () => performJoin(db, joinPolicy, actor, roomId, input.sessionId),
    );
    const room = await freshRoom(db, roomId);
    if (!replayed) return { data: response, revision: toSeq(room.revision) };
    // A stored join answer is history: keep its outcome and participant identity, label it, and
    // read the device's binding and cursor now. Nothing is written on a replay.
    const now = await activeParticipant(db, actor);
    const current = {
      binding: now === null ? null : await bindingOf(db, now.participant, now.room),
      eventCursor: toSeq((now?.room ?? room).last_event_seq),
    };
    return { data: { ...response, replayed: true, current }, revision: toSeq(room.revision) };
  });
}

async function performJoin(
  db: PoolClient,
  joinPolicy: JoinPolicy,
  actor: DeviceActor,
  roomId: string,
  sessionSelector: string | null,
): Promise<DataProjectJoin> {
  await db.query("SELECT pg_advisory_xact_lock($1, $2)", [
    DEVICE_LOCK_NAMESPACE,
    deviceLockKey(actor.deviceId),
  ]);
  const existing = await activeParticipant(db, actor);
  if (existing !== null && existing.room.id !== roomId) {
    throw new CollabRefusal("CONFLICT", "this device is already active in another room", [
      `active in ${existing.room.project_id}`,
    ]);
  }
  if (
    sessionSelector !== null &&
    (existing === null || sessionSelector !== wireId.participant(existing.participant.id))
  ) {
    throw notAParticipant();
  }
  if (existing !== null) {
    const room = await freshRoom(db, roomId);
    return {
      binding: await bindingOf(db, existing.participant, room),
      eventCursor: toSeq(room.last_event_seq),
      replayed: false,
      current: null,
    };
  }

  const room = await freshRoom(db, roomId);
  if (room.state !== "open") throw noSuchRoom();
  const decision = await joinPolicy({ actor, roomId, db });
  if (decision === "undecided") {
    throw new CollabRefusal("CAPABILITY_MISSING", "joining a room is not enabled", [
      "who may join a room is an open decision (HD-B); no production join path exists yet",
    ]);
  }
  if (decision !== "allow")
    throw new CollabRefusal("FORBIDDEN", "this member may not join this room");

  const participantId = randomUUID();
  try {
    await db.query(
      `INSERT INTO collab_participants (id, room_id, device_id, member_id) VALUES ($1, $2, $3, $4)`,
      [participantId, roomId, actor.deviceId, actor.memberId],
    );
  } catch (cause) {
    if (
      (cause as { constraint?: unknown }).constraint === "collab_participants_one_per_member_room"
    ) {
      throw new CollabRefusal(
        "CONFLICT",
        "this member already participates in this room from another device",
      );
    }
    throw cause;
  }
  const bumped = await db.query<{ revision: string }>(
    "UPDATE collab_rooms SET revision = revision + 1 WHERE id = $1 RETURNING revision",
    [roomId],
  );
  await appendEvent(db, roomId, {
    type: "participant.joined",
    audience: { kind: "all" },
    subjectRef: `participant:${wireId.participant(participantId)}`,
    revision: toSeq(bumped.rows[0]?.revision),
    summary: "A participant joined the room",
    payload: { participantId: wireId.participant(participantId) },
  });
  const after = await freshRoom(db, roomId);
  const participant: ParticipantRow = {
    id: participantId,
    room_id: roomId,
    device_id: actor.deviceId,
    member_id: actor.memberId,
    state: "active",
  };
  return {
    binding: await bindingOf(db, participant, after),
    eventCursor: toSeq(after.last_event_seq),
    replayed: false,
    current: null,
  };
}

/** Run `read` in one REPEATABLE READ READ ONLY transaction: one consistency point per answer. */
export async function inSnapshot<T>(pool: Pool, read: (db: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await read(client);
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    broken = await rollback(client);
    throw cause;
  } finally {
    client.release(broken);
  }
}

/** project.inspect: the open rooms of the device's own project, and its own binding or null. */
export async function inspectProject(
  pool: Pool,
  actor: DeviceActor,
  input: OperationInput,
): Promise<OperationOutcome<DataProjectInspect>> {
  return inSnapshot(pool, async (db) => {
    const rooms = await db.query<{
      project_id: string;
      title: string;
      state: "open";
      spec_revision: number | null;
    }>(
      `SELECT project_id, title, state, spec_revision FROM collab_rooms
        WHERE pilot_project_id = $1 AND state = 'open' ORDER BY created_at, id`,
      [actor.projectId],
    );
    const found = await activeParticipant(db, actor);
    if (
      (input.projectId !== null && input.projectId !== found?.room.project_id) ||
      (input.sessionId !== null &&
        (found === null || input.sessionId !== wireId.participant(found.participant.id)))
    ) {
      throw notAParticipant();
    }
    return {
      data: {
        binding: found === null ? null : await bindingOf(db, found.participant, found.room),
        eventCursor: found === null ? 0 : toSeq(found.room.last_event_seq),
        rooms: rooms.rows.map((r) => ({
          roomId: r.project_id,
          title: r.title,
          state: r.state,
          specRevision: r.spec_revision ?? 0,
        })),
      },
      revision: found === null ? 0 : toSeq(found.room.revision),
    };
  });
}
