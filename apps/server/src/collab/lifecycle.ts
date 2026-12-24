import type { Pool, PoolClient } from "pg";
import { parsePathPattern } from "@cocurrent/analysis";
import type {
  ContributionRecord,
  DataContributionWithdraw,
  DataPause,
  DataProjectLeave,
  RoomState,
} from "@cocurrent/contracts";
import type { DeviceActor } from "../pilot/auth.js";
import { appendEvent } from "./events.js";
import { runLedgered } from "./ledger.js";
import { underLock } from "./messages.js";
import {
  CollabRefusal,
  ROOM_COLUMNS,
  bindingOf,
  freshRoom,
  resolveParticipant,
  wireId,
  type OperationInput,
  type OperationOutcome,
  type ParticipantRow,
  type RoomRow,
} from "./participants.js";
import { toSeq, withRoomLock } from "./rooms.js";

/**
 * Participation lifecycle (docs/mcp-collaboration/PLAN.md §7.10, §8.2): pause, leave and the
 * contributor's own withdrawal. Activity and contribution stay separate: pausing releases the
 * caller's exclusive claims and keeps its contribution required; leaving needs no live or offered
 * claims and retains the latest admitted snapshot; a withdrawal removes named paths from the
 * caller's own contribution view only. Forced release, removal and third-party withdrawal are HD-C
 * and do not exist here.
 */

type Queryable = { query: Pool["query"] };
type Contribution = RoomState["participants"][number]["contribution"];

interface ContributionRow {
  readonly participant_id: string;
  readonly final_sequence: string | null;
  readonly final_manifest_hash: string | null;
  readonly final_attempt_id: string | null;
  readonly retained_by: "finish" | "leave" | null;
  readonly transfers: ContributionRecord["transfers"];
  readonly withdrawals: ContributionRecord["withdrawals"];
  readonly revision: number;
}

function contributionOf(row: ContributionRow | undefined): Contribution {
  if (row === undefined) {
    return { state: "required", retained: null, revision: 0, transfers: [], withdrawals: [] };
  }
  return {
    state: "required",
    retained:
      row.final_sequence === null || row.final_manifest_hash === null
        ? null
        : {
            sequence: toSeq(row.final_sequence),
            manifestHash: row.final_manifest_hash,
            candidateId: row.final_attempt_id,
            transition: row.retained_by ?? "finish",
          },
    revision: row.revision,
    transfers: row.transfers,
    withdrawals: row.withdrawals,
  };
}

const CONTRIBUTION_COLUMNS =
  "participant_id, final_sequence::text, final_manifest_hash, final_attempt_id, retained_by, transfers, withdrawals, revision";

/** Every participant's contribution in a room (status). A participant with no row has none yet. */
export async function contributionsOf(
  db: Queryable,
  roomId: string,
): Promise<Map<string, Contribution>> {
  const res = await db.query<ContributionRow>(
    `SELECT ${CONTRIBUTION_COLUMNS} FROM collab_contributions WHERE room_id = $1`,
    [roomId],
  );
  return new Map(res.rows.map((row) => [row.participant_id, contributionOf(row)] as const));
}

async function lockSelf(db: PoolClient, id: string): Promise<ParticipantRow> {
  const res = await db.query<ParticipantRow>(
    "SELECT id, room_id, device_id, member_id, state FROM collab_participants WHERE id = $1 FOR UPDATE",
    [id],
  );
  const row = res.rows[0];
  if (row === undefined) throw new CollabRefusal("NOT_FOUND", "no such participant");
  return row;
}

async function bumpRoom(db: PoolClient, roomId: string): Promise<number> {
  const res = await db.query<{ revision: string }>(
    "UPDATE collab_rooms SET revision = revision + 1 WHERE id = $1 RETURNING revision",
    [roomId],
  );
  return toSeq(res.rows[0]?.revision);
}

/* -------------------------------------------------------------------------- */
/* pause                                                                        */
/* -------------------------------------------------------------------------- */

/** pause: release the caller's exclusive claims; it stays a required contributor (R16). */
export async function pauseParticipant(
  pool: Pool,
  actor: DeviceActor,
  input: OperationInput,
): Promise<OperationOutcome<DataPause>> {
  const { room } = await resolveParticipant(pool, actor, input);
  return withRoomLock(pool, room.id, actor.userId, async (db) => {
    const { replayed, response } = await runLedgered(
      db,
      {
        actorDeviceId: actor.deviceId,
        operation: "pause",
        requestId: input.requestId,
        roomId: room.id,
      },
      input,
      async () => {
        const now = await underLock(db, actor, input, room.id);
        const self = await lockSelf(db, now.participant.id);
        if (self.state !== "active") {
          throw new CollabRefusal("CONFLICT", "only an active participant pauses", [
            `participant state ${self.state}`,
          ]);
        }
        const offered = await db.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM collab_handoffs
            WHERE room_id = $1 AND from_participant_id = $2 AND state = 'offered'`,
          [room.id, self.id],
        );
        if (Number(offered.rows[0]?.n) > 0) {
          throw new CollabRefusal(
            "CLAIMS_HELD",
            "an open handoff offer holds your claims; it is decided by its target or replaced by a new offer",
          );
        }
        const released = await db.query<{ id: string }>(
          `UPDATE collab_claims SET state = 'released', released_at = now(), release_reason = 'paused'
            WHERE owner_participant_id = $1 AND mode = 'exclusive' AND state = 'live'
            RETURNING id`,
          [self.id],
        );
        await db.query("UPDATE collab_participants SET state = 'paused' WHERE id = $1", [self.id]);
        const revision = await bumpRoom(db, room.id);
        const subjectRef = `participant:${wireId.participant(self.id)}`;
        await appendEvent(db, room.id, {
          type: "participant.paused",
          audience: { kind: "all" },
          subjectRef,
          revision,
          summary:
            "A participant paused; its exclusive claims are released and its contribution stays required",
          payload: { participantId: wireId.participant(self.id) },
        });
        if (released.rows.length > 0) {
          await appendEvent(db, room.id, {
            type: "claim.released",
            audience: { kind: "all" },
            subjectRef,
            revision,
            summary: "Claims were released by a pause",
            payload: { claimIds: released.rows.map((r) => wireId.claim(r.id)) },
          });
        }
        const after = await freshRoom(db, room.id);
        return {
          binding: await bindingOf(db, { ...self, state: "paused" }, after),
          eventCursor: toSeq(after.last_event_seq),
          released: released.rows.map((r) => wireId.claim(r.id)).toSorted(),
          replayed: false,
          current: null,
        };
      },
    );
    return withReplay(db, actor, room.id, replayed, response);
  });
}

async function withReplay<T extends { replayed?: boolean; current?: unknown }>(
  db: PoolClient,
  actor: DeviceActor,
  roomId: string,
  replayed: boolean,
  response: T,
): Promise<OperationOutcome<T>> {
  const room = await freshRoom(db, roomId);
  if (!replayed) return { data: response, revision: toSeq(room.revision) };
  const now = await latestParticipant(db, actor, roomId);
  return {
    data: {
      ...response,
      replayed: true,
      current: {
        binding: now === null || now.state === "left" ? null : await bindingOf(db, now, room),
        eventCursor: toSeq(room.last_event_seq),
      },
    },
    revision: toSeq(room.revision),
  };
}

/** The device's most recent participant in `roomId`, in ANY state (a left one included). */
async function latestParticipant(
  db: Queryable,
  actor: DeviceActor,
  roomId: string,
): Promise<ParticipantRow | null> {
  const res = await db.query<ParticipantRow>(
    `SELECT id, room_id, device_id, member_id, state FROM collab_participants
      WHERE room_id = $1 AND device_id = $2 ORDER BY joined_at DESC, id DESC LIMIT 1`,
    [roomId, actor.deviceId],
  );
  return res.rows[0] ?? null;
}

/* -------------------------------------------------------------------------- */
/* project.leave                                                                */
/* -------------------------------------------------------------------------- */

/**
 * project.leave: refused with CLAIMS_HELD while the caller holds live or offered claims (release
 * them with change first). The latest admitted snapshot becomes the retained contribution; later
 * uploads are refused. Without any admitted snapshot there is nothing to retain or require.
 */
export async function leaveRoom(
  pool: Pool,
  actor: DeviceActor,
  input: OperationInput,
): Promise<OperationOutcome<DataProjectLeave>> {
  // Located in any state, so an exact retry after a successful leave replays from the ledger.
  const located = await locateAnyState(pool, actor, input);
  return withRoomLock(pool, located.id, actor.userId, async (db) => {
    const { replayed, response } = await runLedgered(
      db,
      {
        actorDeviceId: actor.deviceId,
        operation: "project.leave",
        requestId: input.requestId,
        roomId: located.id,
      },
      input,
      async () => {
        const now = await underLock(db, actor, input, located.id);
        const self = await lockSelf(db, now.participant.id);
        const held = await db.query<{ value: string; state: string }>(
          `SELECT value, state FROM collab_claims
            WHERE owner_participant_id = $1 AND state IN ('live', 'offered') ORDER BY value`,
          [self.id],
        );
        if (held.rows.length > 0) {
          throw new CollabRefusal(
            "CLAIMS_HELD",
            "release your claims (change to an empty scope, or let an open offer be decided) before leaving",
            held.rows.slice(0, 16).map((c) => `${c.value} (${c.state})`),
          );
        }
        const { retained } = await endParticipation(
          db,
          now.room,
          self.id,
          "A participant left the room",
        );
        const after = await freshRoom(db, now.room.id);
        return {
          binding: null,
          eventCursor: toSeq(after.last_event_seq),
          retained,
          replayed: false,
          current: null,
        };
      },
    );
    return withReplay(db, actor, located.id, replayed, response);
  });
}

/**
 * The end of a participation, under the room lock and with no live or offered claim left: its
 * latest admitted snapshot becomes the retained contribution (later uploads are refused), it is
 * `left`, and the room revision moves. Shared by project.leave and a PM's release of an absent
 * participant (HD-C, company/rooms.ts), so the two can never differ.
 */
export async function endParticipation(
  db: PoolClient,
  room: { id: string; project_id: string },
  participantId: string,
  summary: string,
): Promise<{ revision: number; retained: { sequence: number; manifestHash: string } | null }> {
  const sessionId = wireId.participant(participantId);
  const latest = await db.query<{ sequence: string; manifest_hash: string }>(
    `SELECT sequence::text, manifest_hash FROM session_snapshots
      WHERE project_id = $1 AND session_id = $2 ORDER BY session_snapshots.sequence DESC LIMIT 1`,
    [room.project_id, sessionId],
  );
  const kept = latest.rows[0];
  if (kept !== undefined) {
    await db.query(
      `INSERT INTO collab_contributions
         (participant_id, room_id, project_id, session_id, final_sequence, final_manifest_hash,
          retained_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'leave')
       ON CONFLICT (participant_id) DO UPDATE
         SET final_sequence = EXCLUDED.final_sequence,
             final_manifest_hash = EXCLUDED.final_manifest_hash,
             retained_by = 'leave', final_attempt_id = NULL,
             revision = collab_contributions.revision + 1`,
      [participantId, room.id, room.project_id, sessionId, kept.sequence, kept.manifest_hash],
    );
  }
  await db.query("UPDATE collab_participants SET state = 'left', ended_at = now() WHERE id = $1", [
    participantId,
  ]);
  // An open offer whose every named target has now ended can never be decided: nobody else may
  // accept it, and its offered claims would block the offerer for good (review 34). It is
  // declined, and the offerer keeps its claims, as when a target declines.
  const orphaned = await db.query<{
    id: string;
    from_participant_id: string;
    claim_ids: string[];
    target_participant_ids: string[];
    revision: string;
  }>(
    `UPDATE collab_handoffs h SET state = 'declined', decided_by = $2, decided_at = now(),
            revision = h.revision + 1
      WHERE h.room_id = $1 AND h.state = 'offered' AND h.to_kind = 'participant'
        AND $2 = ANY (h.target_participant_ids)
        AND NOT EXISTS (SELECT 1 FROM collab_participants t
                         WHERE t.id = ANY (h.target_participant_ids)
                           AND t.state IN ('active', 'paused'))
      RETURNING h.id, h.from_participant_id, h.claim_ids, h.target_participant_ids, h.revision::text`,
    [room.id, participantId],
  );
  for (const h of orphaned.rows) {
    await db.query(
      `UPDATE collab_claims SET state = 'live'
        WHERE id = ANY($1::uuid[]) AND owner_participant_id = $2 AND state = 'offered'`,
      [h.claim_ids, h.from_participant_id],
    );
  }
  const revision = await bumpRoom(db, room.id);
  for (const h of orphaned.rows) {
    await appendEvent(db, room.id, {
      type: "handoff.declined",
      audience: {
        kind: "participants",
        participantIds: [
          ...new Set([h.from_participant_id, ...h.target_participant_ids]),
        ].toSorted(),
      },
      subjectRef: `handoff:${wireId.handoff(h.id)}`,
      revision,
      summary: "A handoff offer was declined because its target left; the offerer keeps its claims",
      payload: { handoffId: wireId.handoff(h.id), revision: Number(h.revision) },
    });
  }
  await appendEvent(db, room.id, {
    type: "participant.left",
    audience: { kind: "all" },
    subjectRef: `participant:${sessionId}`,
    revision,
    summary,
    payload: { participantId: sessionId },
  });
  if (kept !== undefined) {
    await appendEvent(db, room.id, {
      type: "contribution.retained",
      audience: { kind: "all" },
      subjectRef: `participant:${sessionId}`,
      revision,
      summary: "A participant that left keeps its latest admitted snapshot in the room",
      payload: { participantId: sessionId, sequence: toSeq(kept.sequence) },
    });
  }
  return {
    revision,
    retained:
      kept === undefined
        ? null
        : { sequence: toSeq(kept.sequence), manifestHash: kept.manifest_hash },
  };
}

async function locateAnyState(
  db: Queryable,
  actor: DeviceActor,
  input: OperationInput,
): Promise<RoomRow> {
  const res = await db.query<RoomRow & { participant_id: string }>(
    `SELECT p.id AS participant_id, ${ROOM_COLUMNS}
       FROM collab_participants p JOIN collab_rooms r ON r.id = p.room_id
      WHERE p.device_id = $1 AND r.pilot_project_id = $2
      ORDER BY (p.state NOT IN ('finished', 'left')) DESC, p.joined_at DESC, p.id DESC LIMIT 1`,
    [actor.deviceId, actor.projectId],
  );
  const row = res.rows[0];
  if (
    row === undefined ||
    (input.projectId !== null && input.projectId !== row.project_id) ||
    (input.sessionId !== null && input.sessionId !== wireId.participant(row.participant_id))
  ) {
    throw new CollabRefusal("NOT_FOUND", "no such participant in a room of this project");
  }
  const { participant_id: _p, ...room } = row;
  return room;
}

/* -------------------------------------------------------------------------- */
/* contribution.withdraw                                                        */
/* -------------------------------------------------------------------------- */

/** The caller's own withdrawal: named paths leave its contribution view, with a reason. */
export async function withdrawContribution(
  pool: Pool,
  actor: DeviceActor,
  input: OperationInput,
): Promise<OperationOutcome<DataContributionWithdraw>> {
  const paths = [...new Set(input.args.paths as string[])].toSorted();
  const bad = paths.flatMap((p) => {
    const parsed = parsePathPattern(p);
    return parsed.ok ? [] : [`${parsed.code}: ${p.slice(0, 80)}`];
  });
  if (bad.length > 0) throw new CollabRefusal("INVALID_INPUT", "unsupported path patterns", bad);
  const { room } = await resolveParticipant(pool, actor, input);
  return withRoomLock(pool, room.id, actor.userId, async (db) => {
    const { replayed, response } = await runLedgered(
      db,
      {
        actorDeviceId: actor.deviceId,
        operation: "contribution.withdraw",
        requestId: input.requestId,
        roomId: room.id,
      },
      input,
      async () => {
        const now = await underLock(db, actor, input, room.id);
        const self = await lockSelf(db, now.participant.id);
        const current = await db.query<ContributionRow>(
          `SELECT ${CONTRIBUTION_COLUMNS} FROM collab_contributions WHERE participant_id = $1 FOR UPDATE`,
          [self.id],
        );
        const revision = current.rows[0]?.revision ?? 0;
        if (input.args.expectedRevision !== revision) {
          throw new CollabRefusal("REVISION_CONFLICT", "your contribution's revision moved", [
            `expected revision ${String(input.args.expectedRevision)}`,
            `current revision ${String(revision)}`,
          ]);
        }
        const withdrawal = {
          paths,
          reason: String(input.args.reason),
          revision: revision + 1,
          recordedAt: new Date().toISOString(),
        };
        const updated = await db.query<ContributionRow>(
          `INSERT INTO collab_contributions
             (participant_id, room_id, project_id, session_id, withdrawals, revision)
           VALUES ($1, $2, $3, $4, jsonb_build_array($5::jsonb), 1)
           ON CONFLICT (participant_id) DO UPDATE
             SET withdrawals = collab_contributions.withdrawals || jsonb_build_array($5::jsonb),
                 revision = collab_contributions.revision + 1
           RETURNING ${CONTRIBUTION_COLUMNS}`,
          [
            self.id,
            room.id,
            room.project_id,
            wireId.participant(self.id),
            JSON.stringify(withdrawal),
          ],
        );
        const roomRevision = await bumpRoom(db, room.id);
        const seq = await appendEvent(db, room.id, {
          type: "contribution.withdrawn",
          audience: { kind: "all" },
          subjectRef: `participant:${wireId.participant(self.id)}`,
          revision: roomRevision,
          summary: "A contributor withdrew paths from its own contribution",
          payload: { participantId: wireId.participant(self.id), revision: revision + 1 },
        });
        return {
          contribution: {
            participantId: wireId.participant(self.id),
            ...(contributionOf(updated.rows[0]) as Omit<ContributionRecord, "participantId">),
          },
          eventSeq: seq,
          replayed: false,
          current: null,
        };
      },
    );
    const after = await freshRoom(db, room.id);
    if (!replayed) return { data: response, revision: toSeq(after.revision) };
    const { participant } = await resolveParticipant(db, actor, input);
    const row = await db.query<ContributionRow>(
      `SELECT ${CONTRIBUTION_COLUMNS} FROM collab_contributions WHERE participant_id = $1`,
      [participant.id],
    );
    return {
      data: {
        ...response,
        replayed: true,
        current: {
          contribution: {
            participantId: wireId.participant(participant.id),
            ...(contributionOf(row.rows[0]) as Omit<ContributionRecord, "participantId">),
          },
        },
      },
      revision: toSeq(after.revision),
    };
  });
}
