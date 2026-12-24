import { notDeleted } from "../pilot/auth.js";
import type { Pool } from "pg";
import { ROOM_COLUMNS, inSnapshot, type RoomRow } from "../collab/participants.js";
import { roomVerificationView } from "../collab/verification.js";
import { can, type Access } from "./access.js";

/**
 * The overview's pulse (docs/company-dashboard/PLAN.md Task 5.4): what needs the caller, how the
 * open rooms' checks stand, and what people did lately. Health is "all_passing" only when every
 * open room's current combined check passed; no rooms is "no_rooms", never a pass.
 */

/** Activity people act on; delivery, inspection and credential bookkeeping stay out. */
const SHOWN = [
  "spec.approved",
  "spec.rejected",
  "spec.approval_requested",
  "knowledge.moved_to_draft",
  "thread.opened",
  "share.published",
  "note.published",
  "note.retired",
  "room.opened",
  "room.closed",
  "room.participant_released",
  "member.added",
  "member.removed",
  "member.authority_changed",
  "member.role_changed",
  "file.shared",
  "project.created",
];

export async function overviewPulse(pool: Pool, access: Access) {
  const projectId = access.projectId;
  const userId = access.actor.userId;
  const counts = await pool.query<{ pending: number; requests: number; unread: number }>(
    `SELECT
       (SELECT count(*)::int FROM collab_spec_proposals
         WHERE pilot_project_id = $1 AND state = 'pending') AS pending,
       (SELECT count(*)::int FROM pilot_project_access_requests
         WHERE project_id = $1 AND state = 'pending'
           AND ${notDeleted("user_id")}) AS requests,
       (SELECT count(*)::int FROM pilot_threads t
          LEFT JOIN pilot_thread_reads r ON r.thread_id = t.id AND r.user_id = $2
         WHERE t.project_id = $1
           AND (r.last_read_at IS NULL OR r.last_read_at < t.last_message_at)
           AND (SELECT m.author_id FROM pilot_thread_messages m WHERE m.thread_id = t.id
                 ORDER BY m.created_at DESC, m.id DESC LIMIT 1) <> $2) AS unread`,
    [projectId, userId],
  );
  const c = counts.rows[0] ?? { pending: 0, requests: 0, unread: 0 };

  const rooms = await inSnapshot(pool, async (db) => {
    const open = await db.query<RoomRow>(
      `SELECT ${ROOM_COLUMNS} FROM collab_rooms r
        WHERE r.pilot_project_id = $1 AND r.state = 'open' ORDER BY r.created_at, r.id LIMIT 20`,
      [projectId],
    );
    const out = [];
    for (const room of open.rows) {
      // No production runner is wired, so an unpinned room honestly reads setup_required.
      const view = await roomVerificationView(db, room, false);
      out.push({ id: room.id, title: room.title, verification: view.verification.state });
    }
    return out;
  });

  const activity = await pool.query<{
    action: string;
    actor_label: string;
    subject_ref: string;
    detail: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT action, actor_label, subject_ref, detail, created_at FROM pilot_activity
      WHERE project_id = $1 AND action = ANY ($2::text[])
      ORDER BY created_at DESC, id DESC LIMIT 15`,
    [projectId, SHOWN],
  );

  return {
    attention: {
      awaitingMyDecision: can(access, "approval.decide") ? c.pending : 0,
      pendingReviews: c.pending,
      accessRequests: can(access, "members.manage.engineers") ? c.requests : null,
      unreadThreads: access.actor.kind === "user" ? c.unread : 0,
    },
    health: {
      summary:
        rooms.length === 0
          ? "no_rooms"
          : rooms.every((r) => r.verification === "complete_passed")
            ? "all_passing"
            : "needs_attention",
      rooms,
    },
    activity: activity.rows.map((a) => ({
      action: a.action,
      actor: a.actor_label,
      subject: {
        ref: a.subject_ref,
        title: typeof a.detail.title === "string" ? a.detail.title : null,
      },
      at: a.created_at,
    })),
  };
}
