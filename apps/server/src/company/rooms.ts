import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { appendEvent } from "../collab/events.js";
import { activeClaims } from "../collab/intents.js";
import { contributionsOf, endParticipation } from "../collab/lifecycle.js";
import { fromWire } from "../collab/messages.js";
import { ROOM_COLUMNS, inSnapshot, wireId, type RoomRow } from "../collab/participants.js";
import { planSteps } from "../collab/plan.js";
import { withRoomLock } from "../collab/rooms.js";
import { presenceOf, roomVerificationView } from "../collab/verification.js";
import { PilotError, invalid, notFound } from "../pilot/errors.js";
import {
  bodyObject,
  ok,
  recordActivity,
  rejectUnknown,
  requireString,
  requireUuid,
  type PilotDeps,
} from "../pilot/routes.js";
import { can } from "./access.js";
import { inTransaction } from "./members.js";
import { people, projectAccess } from "./routes.js";

/**
 * Rooms in the dashboard (docs/company-dashboard/SPEC.md D8, D9). A PM opens a room at the
 * project's active approved revision, in the dashboard or from a session, as `rooms.create` and
 * `rooms.sessionsMayCreate` allow. Every member reads a room: participants, presence, claims,
 * rejected requests (conflicts), plan, handoffs and the verification view the engine computes
 * (`roomVerificationView`). A PM closes a room in the dashboard, and only once no participant is
 * active or paused. HD-C (decided 2026-09-24): a PM may release a participant whose companion is
 * absent, with a reason, and that is exactly the participant's own leave (`endParticipation`):
 * its claims are released, its latest admitted snapshot stays, its participation ends.
 */

type RoomRoute = { Params: { projectId: string; roomId: string } };

/**
 * Participants whose person can still act: a current membership and an enabled account. Someone
 * removed or disabled can never finish or leave (their device no longer authenticates), so they do
 * not keep a room open. Their claims stay until a PM releases them (HD-C, below).
 */
const STILL_HERE = `JOIN pilot_memberships sm ON sm.id = p.member_id
  JOIN pilot_users su ON su.id = sm.user_id AND su.disabled_at IS NULL`;

export function registerRoomRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/rooms", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read");
    const res = await pool.query<{
      id: string;
      project_id: string;
      title: string;
      state: "open" | "closed";
      spec_revision: number | null;
      created_at: Date;
      working: number;
      participants: number;
    }>(
      `SELECT r.id, r.project_id, r.title, r.state, r.spec_revision, r.created_at,
              (SELECT count(*)::int FROM collab_participants p ${STILL_HERE}
                WHERE p.room_id = r.id AND p.state IN ('active', 'paused')) AS working,
              (SELECT count(*)::int FROM collab_participants p WHERE p.room_id = r.id) AS participants
         FROM collab_rooms r WHERE r.pilot_project_id = $1
        ORDER BY r.state DESC, r.created_at DESC, r.id LIMIT 200`,
      [access.projectId],
    );
    return ok(reply, {
      rooms: res.rows.map((r) => ({
        id: r.id,
        roomId: r.project_id,
        title: r.title,
        state: r.state,
        specRevision: r.spec_revision ?? 0,
        createdAt: r.created_at,
        working: r.working,
        participants: r.participants,
      })),
      canCreate: can(access, "room.create"),
      canClose: can(access, "room.close"),
    });
  });

  app.post<{ Params: { projectId: string } }>("/projects/:projectId/rooms", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "room.create", true);
    const body = bodyObject(req);
    rejectUnknown(body, ["title"]);
    const title = requireString(body, "title", 200);
    const member = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
      [access.projectId, access.actor.userId],
    );
    const memberId = member.rows[0]?.id;
    if (memberId === undefined) throw notFound("no such project");
    const id = randomUUID();
    const ws = `ws.${id}`;
    const specRevision = await inTransaction(pool, async (db) => {
      // An approval holds the lead row while it advances the open rooms; waiting on it here means
      // a room is never inserted behind an approval that cannot see it.
      await db.query("SELECT 1 FROM collab_project_leads WHERE pilot_project_id = $1 FOR SHARE", [
        access.projectId,
      ]);
      const head = await db.query<{ revision: number | null }>(
        "SELECT max(revision) AS revision FROM collab_spec_revisions WHERE pilot_project_id = $1",
        [access.projectId],
      );
      const revision = head.rows[0]?.revision ?? null;
      if (revision === null) {
        throw new PilotError(
          "CONFLICT",
          "a room opens at an approved revision; nothing is approved yet",
          ["NO_APPROVED_REVISION"],
        );
      }
      // The room's own verification scope (0001), led by the member who opened it. Its name is
      // the room id: `projects.name` is unique server-wide, and a title is free text per project.
      await db.query("INSERT INTO projects (id, name, lead_member_id) VALUES ($1, $1, $2)", [
        ws,
        wireId.member(memberId),
      ]);
      await db.query(
        `INSERT INTO collab_rooms (id, project_id, pilot_project_id, title, spec_revision)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, ws, access.projectId, title, revision],
      );
      return revision;
    });
    const who = await people(pool, [access.actor.userId]);
    await recordActivity(pool, {
      projectId: access.projectId,
      action: "room.opened",
      actorKind: access.actor.kind,
      actorId: access.actor.userId,
      actorLabel: who.get(access.actor.userId)?.name ?? "someone",
      subjectRef: `room:${id}`,
      detail: { title, specRevision },
    });
    return ok(reply, { id, roomId: ws, specRevision }, 201);
  });

  app.get<RoomRoute>("/projects/:projectId/rooms/:roomId", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read");
    const roomId = requireUuid(req.params.roomId, "roomId");
    const view = await inSnapshot(pool, async (db) => {
      const found = await db.query<RoomRow & { created_at: Date }>(
        `SELECT ${ROOM_COLUMNS}, r.created_at FROM collab_rooms r
          WHERE r.id = $1 AND r.pilot_project_id = $2`,
        [roomId, access.projectId],
      );
      const room = found.rows[0];
      if (room === undefined) throw notFound("no such room");
      const verification = await roomVerificationView(
        db,
        room,
        deps.collab?.verification?.runnerReady() ?? false,
      );
      const members = await db.query<{
        id: string;
        user_id: string;
        task_role: string;
        state: string;
        joined_at: Date;
        removed: boolean;
      }>(
        `SELECT p.id, m.user_id, m.task_role, p.state, p.joined_at,
                (m.removed_at IS NOT NULL OR u.disabled_at IS NOT NULL) AS removed
           FROM collab_participants p JOIN pilot_membership_records m ON m.id = p.member_id
           JOIN pilot_users u ON u.id = m.user_id
          WHERE p.room_id = $1 ORDER BY p.joined_at, p.id`,
        [room.id],
      );
      const rejected = await db.query<{
        participant_id: string;
        outcome: string;
        conflicts: unknown[];
        created_at: Date;
      }>(
        `SELECT DISTINCT ON (r.participant_id) r.participant_id, r.outcome, r.conflicts, r.created_at
           FROM collab_intent_requests r JOIN collab_participants p ON p.id = r.participant_id
          WHERE p.room_id = $1 ORDER BY r.participant_id, r.ordinal DESC`,
        [room.id],
      );
      const lastRequest = new Map(rejected.rows.map((r) => [r.participant_id, r]));
      const contributions = await contributionsOf(db, room.id);
      const handoffs = await db.query<{
        id: string;
        from_participant_id: string;
        to_kind: string;
        to_task_role: string | null;
        scope_paths: string[];
        summary: string;
        state: string;
        created_at: Date;
      }>(
        `SELECT id, from_participant_id, to_kind, to_task_role, scope_paths, summary, state, created_at
           FROM collab_handoffs WHERE room_id = $1 ORDER BY created_at DESC, id LIMIT 50`,
        [room.id],
      );
      const participants = [];
      for (const m of members.rows) {
        const sessionId = wireId.participant(m.id);
        const last = lastRequest.get(m.id);
        participants.push({
          participantId: sessionId,
          userId: m.user_id,
          taskRole: m.task_role,
          state: m.state,
          // Their session can no longer act: removed from the project, or their account disabled.
          removed: m.removed,
          joinedAt: m.joined_at,
          presence: verification.presence.get(sessionId)?.presence ?? "absent",
          lastHeartbeatAt: verification.presence.get(sessionId)?.lastHeartbeatAt ?? null,
          captureBlocked: verification.presence.get(sessionId)?.captureBlocked ?? null,
          claims: (await activeClaims(db, m.id)).map((c) => ({
            kind: c.kind,
            mode: c.mode,
            value: c.value,
            state: c.state,
          })),
          requested:
            last === undefined || last.outcome !== "rejected"
              ? null
              : { conflicts: last.conflicts, at: last.created_at },
          contribution: contributions.get(m.id)?.state ?? "required",
        });
      }
      return {
        room,
        participants,
        verification,
        plan: await planSteps(db, room.id),
        handoffs: handoffs.rows,
      };
    });
    const userIds = view.participants.map((x) => x.userId);
    // Two answers: the list of who is in the room, and the names on what was written there.
    const who = await people(pool, userIds);
    const listed = await people(pool, userIds, true);
    const byParticipant = new Map(view.participants.map((x) => [x.participantId, x.userId]));
    const nameOf = (participantId: string) =>
      who.get(byParticipant.get(wireId.participant(participantId)) ?? "") ?? null;
    const { room, verification } = view;
    return ok(reply, {
      room: {
        id: room.id,
        roomId: room.project_id,
        title: room.title,
        state: room.state,
        specRevision: room.spec_revision ?? 0,
        pinned: room.epoch_id !== null,
        createdAt: room.created_at,
      },
      participants: view.participants.map(({ userId, ...x }) => ({
        ...x,
        user: listed.get(userId) ?? null,
      })),
      plan: view.plan,
      handoffs: view.handoffs.map((h) => ({
        id: h.id,
        from: nameOf(h.from_participant_id),
        to: h.to_kind === "task_role" ? { taskRole: h.to_task_role } : { participant: true },
        paths: h.scope_paths,
        summary: h.summary,
        state: h.state,
        at: h.created_at,
      })),
      verification: {
        state: verification.verification.state,
        reasons: verification.verification.reasons,
        candidate:
          verification.candidate === null
            ? null
            : {
                status: verification.candidate.status,
                excluded: verification.candidate.excludedSessions.length,
              },
        findings: verification.findings.length,
        coverage: verification.coverage,
      },
      canClose: can(access, "room.close") && room.state === "open",
      canRelease: can(access, "room.release") && room.state === "open",
    });
  });

  app.post<RoomRoute>("/projects/:projectId/rooms/:roomId/close", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "room.close", true);
    const roomId = requireUuid(req.params.roomId, "roomId");
    const found = await pool.query<{ project_id: string }>(
      "SELECT project_id FROM collab_rooms WHERE id = $1 AND pilot_project_id = $2",
      [roomId, access.projectId],
    );
    const ws = found.rows[0]?.project_id;
    if (ws === undefined) throw notFound("no such room");
    const at = await withRoomLock(pool, roomId, access.actor.userId, async (db) => {
      const room = await db.query<{ state: string; revision: string }>(
        "SELECT state, revision FROM collab_rooms WHERE id = $1",
        [roomId],
      );
      if (room.rows[0]?.state !== "open") {
        throw new PilotError("CONFLICT", "this room is already closed", ["ROOM_CLOSED"]);
      }
      const working = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM collab_participants p ${STILL_HERE}
          WHERE p.room_id = $1 AND p.state IN ('active', 'paused')`,
        [roomId],
      );
      const n = working.rows[0]?.n ?? 0;
      if (n > 0) {
        throw new PilotError(
          "CONFLICT",
          "people are still working in this room; they finish or leave first",
          ["ROOM_IN_USE", `${String(n)} working`],
        );
      }
      const bumped = await db.query<{ revision: string }>(
        "UPDATE collab_rooms SET state = 'closed', revision = revision + 1 WHERE id = $1 RETURNING revision",
        [roomId],
      );
      const revision = Number(bumped.rows[0]?.revision ?? 0);
      await appendEvent(db, roomId, {
        type: "room.closed",
        audience: { kind: "all" },
        subjectRef: `room:${ws}`,
        revision,
        summary: "The room was closed by a PM.",
      });
      return revision;
    });
    const who = await people(pool, [access.actor.userId]);
    await recordActivity(pool, {
      projectId: access.projectId,
      action: "room.closed",
      actorKind: "user",
      actorId: access.actor.userId,
      actorLabel: who.get(access.actor.userId)?.name ?? "someone",
      subjectRef: `room:${roomId}`,
      detail: { revision: at },
    });
    return ok(reply, { id: roomId, state: "closed" });
  });

  app.post<{ Params: { projectId: string; roomId: string; participantId: string } }>(
    "/projects/:projectId/rooms/:roomId/participants/:participantId/release",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "room.release", true);
      const roomId = requireUuid(req.params.roomId, "roomId");
      const participantId = fromWire("pt", req.params.participantId);
      if (participantId === null) throw invalid("participantId must be a participant id (pt.…)");
      const body = bodyObject(req);
      rejectUnknown(body, ["reason"]);
      const reason = requireString(body, "reason", 500);
      const found = await pool.query<{ project_id: string }>(
        "SELECT project_id FROM collab_rooms WHERE id = $1 AND pilot_project_id = $2",
        [roomId, access.projectId],
      );
      if (found.rows[0] === undefined) throw notFound("no such room");
      const done = await withRoomLock(pool, roomId, access.actor.userId, async (db) => {
        const room = await db.query<{ id: string; project_id: string; state: string }>(
          "SELECT id, project_id, state FROM collab_rooms WHERE id = $1",
          [roomId],
        );
        const r = room.rows[0];
        if (r?.state !== "open") {
          throw new PilotError("CONFLICT", "this room is closed", ["ROOM_CLOSED"]);
        }
        const self = await db.query<{ state: string; age_ms: string | null }>(
          `SELECT state, (EXTRACT(EPOCH FROM (now() - COALESCE(last_heartbeat_at, joined_at))) * 1000)::bigint::text AS age_ms
             FROM collab_participants WHERE id = $1 AND room_id = $2 FOR UPDATE`,
          [participantId, roomId],
        );
        const p = self.rows[0];
        if (p === undefined) throw notFound("no such participant in this room");
        if (p.state !== "active" && p.state !== "paused") {
          throw new PilotError("CONFLICT", "this participant is no longer working here", [
            "PARTICIPANT_NOT_WORKING",
            p.state,
          ]);
        }
        if (presenceOf(p.age_ms === null ? null : Number(p.age_ms)) !== "absent") {
          throw new PilotError(
            "CONFLICT",
            "this participant's companion is still being seen; they release or leave themselves",
            ["PARTICIPANT_PRESENT"],
          );
        }
        const offered = await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM collab_claims WHERE owner_participant_id = $1 AND state = 'offered'",
          [participantId],
        );
        if ((offered.rows[0]?.n ?? 0) > 0) {
          throw new PilotError(
            "CONFLICT",
            "an open handoff offer holds these claims; its target decides it",
            ["CLAIMS_OFFERED"],
          );
        }
        const released = await db.query<{ id: string }>(
          `UPDATE collab_claims SET state = 'released', released_at = now(), release_reason = 'released_by_pm'
            WHERE owner_participant_id = $1 AND state = 'live' RETURNING id`,
          [participantId],
        );
        const ended = await endParticipation(
          db,
          r,
          participantId,
          "A PM released an absent participant; its claims are released and its latest saved work stays",
        );
        const claimIds = released.rows.map((c) => wireId.claim(c.id)).toSorted();
        if (claimIds.length > 0) {
          await appendEvent(db, roomId, {
            type: "claim.released",
            audience: { kind: "all" },
            subjectRef: `participant:${wireId.participant(participantId)}`,
            revision: ended.revision,
            summary: "Claims were released by a PM",
            payload: { claimIds },
          });
        }
        return { released: claimIds, retained: ended.retained };
      });
      // As after the participant's own leave (operations.ts `poked`): verification re-selects.
      deps.collab?.verification?.poke(roomId, "leave");
      const who = await people(pool, [access.actor.userId]);
      const wire = wireId.participant(participantId);
      await recordActivity(pool, {
        projectId: access.projectId,
        action: "room.participant_released",
        actorKind: "user",
        actorId: access.actor.userId,
        actorLabel: who.get(access.actor.userId)?.name ?? "someone",
        subjectRef: `room:${roomId}`,
        detail: { participantId: wire, reason },
      });
      return ok(reply, { participantId: wire, state: "left", ...done });
    },
  );
}
