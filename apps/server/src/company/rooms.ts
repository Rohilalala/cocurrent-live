import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { CheckProfile } from "@cocurrent/contracts";
import type { Pool } from "pg";
import { COMMIT_PATTERN, visible } from "../collab/checks.js";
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
import { can, type Access } from "./access.js";
import { approvalOf } from "./checks.js";
import { BranchUnreadable, ChecksUnreachable } from "../collab/checks-client.js";
import { requireDashboard } from "./review.js";
import { inTransaction } from "./members.js";
import { approverOf, people, projectAccess } from "./routes.js";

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

/** The commit a room would start from: the one asked for, else the branch's newest. */
async function startingCommit(deps: PilotDeps, access: Access, requested: unknown) {
  if (requested !== undefined) {
    if (access.actor.kind === "device") {
      throw invalid("a coding session does not choose the starting commit");
    }
    if (typeof requested !== "string" || !COMMIT_PATTERN.test(requested)) {
      throw invalid("baseCommit must be a full commit hash");
    }
  }
  const checks = deps.collab?.verification?.checks;
  // One look, which everything after goes by: the service may fall silent or come back in between.
  // `configured` first, so that one going silent between the two reads counts as silent.
  const configured = checks?.configured(access.projectId);
  const reachable = checks?.reachable() ?? true;
  if (!reachable && requested !== undefined) throw new ChecksUnreachable();
  if (!reachable || checks === undefined || configured === undefined) {
    return { configured, reachable, commit: null };
  }
  if (requested === undefined) {
    const commits = await checks.commits(access.projectId);
    return { configured, reachable, commit: commits?.[0] ?? null, unreadable: commits === null };
  }
  const commit = await checks.find(access.projectId, requested);
  if (commit?.onBranch !== true) {
    throw new PilotError("CONFLICT", "that commit is not on the project's baseline branch", [
      "COMMIT_NOT_ON_BRANCH",
    ]);
  }
  return { configured, reachable, commit };
}

interface Pins {
  readonly epochId: string;
  readonly baseCommit: string;
  readonly profileDigest: string;
}

async function recordPin(pool: Pool, access: Access, roomId: string, pins: Pins): Promise<void> {
  const who = await people(pool, [access.actor.userId]);
  await recordActivity(pool, {
    projectId: access.projectId,
    action: "room.pinned",
    actorKind: access.actor.kind,
    actorId: access.actor.userId,
    actorLabel: who.get(access.actor.userId)?.name ?? "someone",
    subjectRef: `room:${roomId}`,
    detail: {
      baseCommit: pins.baseCommit,
      profileDigest: pins.profileDigest,
      epochId: pins.epochId,
    },
  });
}

/** What a room is checked against, or why it is not and whether this person can change that. */
async function roomChecksView(deps: PilotDeps, access: Access, room: RoomRow) {
  const checks = deps.collab?.verification?.checks;
  const configured = checks?.configured(access.projectId);
  const approval = await approvalOf(
    deps.pool,
    access.projectId,
    configured,
    checks?.reachable() ?? true,
  );
  const approver = await approverOf(deps.pool, access.projectId);
  let pinned = null;
  if (room.base_commit !== null) {
    const row = (
      await deps.pool.query<{
        profile: CheckProfile;
        profile_digest: string;
        approved_by_user: string;
        approved_at: Date;
      }>(
        `SELECT profile, profile_digest, approved_by_user, approved_at
           FROM collab_check_profiles WHERE id = $1 AND pilot_project_id = $2`,
        [room.profile_id, access.projectId],
      )
    ).rows[0];
    // A silent service leaves the subject out; the commit itself is the room's own.
    const commit = await checks?.commit(access.projectId, room.base_commit).catch(() => null);
    const by = await people(deps.pool, row === undefined ? [] : [row.approved_by_user], true);
    pinned = {
      baseCommit: room.base_commit,
      subject: commit?.subject ?? null,
      committedAt: commit?.at ?? null,
      check:
        row === undefined
          ? null
          : {
              digest: row.profile_digest,
              commands: row.profile.commands.map((c) =>
                visible([c.executable, ...c.argv].join(" ")),
              ),
              approvedBy: by.get(row.approved_by_user)?.name ?? null,
              approvedAt: row.approved_at,
              configured: row.profile_digest === configured?.digest,
            },
    };
  }
  return {
    state: approval.state,
    approver: approver?.name ?? null,
    canPin: room.state === "open" && room.base_commit === null && can(access, "room.create"),
    pinned,
  };
}

/**
 * Participants whose person can still act: a current membership and an enabled account. Someone
 * removed or disabled can never finish or leave (their device no longer authenticates), so they do
 * not keep a room open. Their claims stay until a PM releases them (HD-C, below).
 */
const STILL_HERE = `JOIN pilot_memberships sm ON sm.id = p.member_id
  JOIN pilot_users su ON su.id = sm.user_id AND su.disabled_at IS NULL`;

const refuse = (message: string, reason: string) => new PilotError("CONFLICT", message, [reason]);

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
    rejectUnknown(body, ["title", "baseCommit"]);
    const title = requireString(body, "title", 200);
    const member = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
      [access.projectId, access.actor.userId],
    );
    const memberId = member.rows[0]?.id;
    if (memberId === undefined) throw notFound("no such project");
    // Git is asked before anything is locked.
    const start = await startingCommit(deps, access, body.baseCommit);
    const id = randomUUID();
    const ws = `ws.${id}`;
    const {
      specRevision,
      pins: opened,
      unchecked: why,
    } = await inTransaction(pool, async (db) => {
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
      // Under the lead lock: an approval of the check committed before this is seen here.
      const approval = await approvalOf(db, access.projectId, start.configured, start.reachable);
      // A project that has approved a check gets a checked room or none: opened now it would be
      // unchecked with nothing saying so.
      if (approval.state === "unreachable" && approval.latest !== null) {
        throw new PilotError(
          "CONFLICT",
          "the checks service is not reachable, so the room would open without its check; " +
            "try again in a moment",
          ["CHECKS_UNREACHABLE"],
        );
      }
      // The same for a branch that cannot be read just now.
      if (approval.profileId !== null && start.unreadable === true) throw new BranchUnreadable();
      const pins =
        approval.profileId === null || start.commit === null
          ? null
          : {
              epochId: `epoch.${randomUUID()}`,
              baseCommit: start.commit.commit,
              subject: start.commit.subject,
              profileId: approval.profileId,
              profileDigest: start.configured?.digest ?? "",
            };
      await db.query(
        `INSERT INTO collab_rooms
           (id, project_id, pilot_project_id, title, spec_revision, epoch_id, base_commit, profile_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          ws,
          access.projectId,
          title,
          revision,
          pins?.epochId ?? null,
          pins?.baseCommit ?? null,
          pins?.profileId ?? null,
        ],
      );
      // Why this room has no checks, for the answer: the check's own state, or the branch.
      const unchecked =
        pins !== null ? null : approval.state === "approved" ? "no_commit" : approval.state;
      return { specRevision: revision, pins, unchecked };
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
    if (opened !== null) await recordPin(pool, access, id, opened);
    return ok(
      reply,
      {
        id,
        roomId: ws,
        specRevision,
        checks:
          opened === null
            ? { pinned: null, reason: why }
            : { pinned: { baseCommit: opened.baseCommit, subject: opened.subject }, reason: null },
      },
      201,
    );
  });

  /** A room opened without checks is set up later, once. A new starting commit is a new room. */
  app.post<RoomRoute>("/projects/:projectId/rooms/:roomId/pins", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "room.create", true);
    requireDashboard(access);
    const roomId = requireUuid(req.params.roomId, "roomId");
    const body = bodyObject(req);
    rejectUnknown(body, ["baseCommit"]);
    const found = await pool.query<{ project_id: string }>(
      "SELECT project_id FROM collab_rooms WHERE id = $1 AND pilot_project_id = $2",
      [roomId, access.projectId],
    );
    const ws = found.rows[0]?.project_id;
    if (ws === undefined) throw notFound("no such room");
    const start = await startingCommit(deps, access, body.baseCommit);
    const set = await withRoomLock(pool, roomId, access.actor.userId, async (db) => {
      const room = await db.query<{ state: string; epoch_id: string | null }>(
        "SELECT state, epoch_id FROM collab_rooms WHERE id = $1",
        [roomId],
      );
      if (room.rows[0]?.state !== "open") throw refuse("this room is closed", "ROOM_CLOSED");
      if (room.rows[0]?.epoch_id !== null) {
        throw refuse("this room already has its checks; open a new room instead", "ROOM_PINNED");
      }
      if (!start.reachable) throw new ChecksUnreachable();
      const approval = await approvalOf(db, access.projectId, start.configured);
      if (start.configured === undefined) {
        throw refuse("no check is configured for this project", "CHECKS_NOT_CONFIGURED");
      }
      if (approval.profileId === null) {
        throw refuse("the configured check is not approved", "CHECK_NOT_APPROVED");
      }
      if (start.unreadable === true) throw new BranchUnreadable();
      if (start.commit === null) {
        throw refuse("the baseline branch has no readable commit", "COMMIT_NOT_ON_BRANCH");
      }
      const pins = {
        epochId: `epoch.${randomUUID()}`,
        baseCommit: start.commit.commit,
        subject: start.commit.subject,
        profileId: approval.profileId,
        profileDigest: start.configured.digest,
      };
      const bumped = await db.query<{ revision: string }>(
        `UPDATE collab_rooms
            SET epoch_id = $2, base_commit = $3, profile_id = $4, revision = revision + 1
          WHERE id = $1 RETURNING revision`,
        [roomId, pins.epochId, pins.baseCommit, pins.profileId],
      );
      // How sessions already in the room learn it: the event log their companions and hooks read.
      await appendEvent(db, roomId, {
        type: "room.checks_on",
        audience: { kind: "all" },
        subjectRef: `room:${ws}`,
        revision: Number(bumped.rows[0]?.revision ?? 0),
        summary: `Checks are on for this room. Start your companion so saved work is checked: cocurrent-pilot companion --room ${ws}`,
      });
      return pins;
    });
    await recordPin(pool, access, roomId, set);
    deps.collab?.verification?.poke(roomId, "pinned");
    return ok(reply, { pinned: { baseCommit: set.baseCommit, subject: set.subject } });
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
      const verification = await roomVerificationView(db, room, deps.collab?.verification?.checks, {
        turn: deps.collab?.verification?.turnOf(room.id),
        trouble: deps.collab?.verification?.troubleOf(room.id),
      });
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
    /** The last finished check as the page says it: its outcome, its time and whose work. */
    const lastCheckView = (
      last: NonNullable<typeof verification.verification.lastCompleted> | null,
    ) => {
      const names = (ids: readonly string[]) => [
        ...new Set(ids.map((id) => listed.get(byParticipant.get(id) ?? "")?.name ?? "A session")),
      ];
      if (last === null) return null;
      const { report } = last;
      const whose = (files: readonly { path: string; sessionIds: readonly string[] }[]) =>
        files.map((f) => ({ path: f.path, who: names(f.sessionIds) }));
      return {
        status: last.status,
        at: last.recordedAt,
        current: last.currency === "current",
        covers: names(last.covers),
        newer: names(last.newer),
        ...(report !== undefined &&
          can(access, "check.output") && {
            report: {
              reason: report.reason,
              files: whose(report.files ?? []),
              moreFiles: report.moreFiles ?? 0,
              ...(report.leftOut && {
                leftOut: whose(report.leftOut),
                moreLeftOut: report.moreLeftOut ?? 0,
              }),
              ...(report.replaced && {
                replaced: whose(report.replaced),
                moreReplaced: report.moreReplaced ?? 0,
              }),
              output: report.output ?? null,
              outputExpired: report.outputExpired === true,
            },
          }),
      };
    };
    const checks = await roomChecksView(deps, access, room);
    return ok(reply, {
      checks,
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
        check: verification.verification.check ?? null,
        lastCheck: lastCheckView(verification.verification.lastCompleted ?? null),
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
