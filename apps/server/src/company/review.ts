import type { GraphNode, RequirementsGraph } from "@cocurrent/context";
import type { FastifyInstance } from "fastify";
import { readApprovedSpec, reviewSpecProposal } from "../collab/spec.js";
import { requireUuid, ok, type PilotDeps } from "../pilot/routes.js";
import { can } from "./access.js";
import { collectionOf } from "./collections.js";
import { principalOf } from "./drafts.js";
import { approverOf, people, projectAccess, specError, type Person } from "./routes.js";

/**
 * Proposal review (docs/company-dashboard/SPEC.md D2): every member reads a proposal through the
 * approved-spec engine's own review, plus who holds the affected tasks right now. Spec proposals
 * live under `/spec/proposals` because `/proposals` is the pilot-knowledge wire contract.
 */

type Db = PilotDeps["pool"];

interface ProposalRow {
  readonly id: string;
  readonly state: "pending" | "approved" | "rejected";
  readonly base_revision: number;
  readonly submitted_by_user: string;
  readonly submitted_via: "user" | "device";
  readonly created_at: Date;
  readonly rejected_by: string | null;
  readonly rejected_at: Date | null;
  readonly rejection_reason: string | null;
  readonly title: string | null;
  readonly approved_revision: number | null;
}

const PROPOSAL_SELECT = `
  SELECT p.id, p.state, p.base_revision, p.submitted_by_user, p.submitted_via, p.created_at,
         p.rejected_by, p.rejected_at, p.rejection_reason, d.title, r.revision AS approved_revision
    FROM collab_spec_proposals p
    LEFT JOIN collab_spec_drafts d ON d.proposal_id = p.id
    LEFT JOIN collab_spec_revisions r ON r.proposal_id = p.id`;

async function currentRevision(db: Db, projectId: string): Promise<number> {
  const res = await db.query<{ revision: number | null }>(
    "SELECT max(revision) AS revision FROM collab_spec_revisions WHERE pilot_project_id = $1",
    [projectId],
  );
  return res.rows[0]?.revision ?? 0;
}

function summary(row: ProposalRow, current: number, who: Map<string, Person>) {
  return {
    id: row.id,
    title: row.title,
    state: row.state,
    baseRevision: row.base_revision,
    stale: row.state === "pending" && row.base_revision !== current,
    submittedBy: who.get(row.submitted_by_user) ?? null,
    submittedVia: row.submitted_via,
    submittedAt: row.created_at,
    approvedRevision: row.approved_revision,
    rejection:
      row.state === "rejected"
        ? {
            by: row.rejected_by === null ? null : (who.get(row.rejected_by) ?? null),
            at: row.rejected_at,
            reason: row.rejection_reason,
          }
        : null,
  };
}

/** Each changed record as it was in the base revision and as the proposal would make it. */
function changesOf(
  base: RequirementsGraph | null,
  graph: RequirementsGraph,
  diff: { addedIds: string[]; changedIds: string[]; retiredIds: string[] },
) {
  const before = new Map((base?.nodes ?? []).map((n) => [n.id, n]));
  const after = new Map(graph.nodes.map((n) => [n.id, n]));
  const entry = (id: string, change: "added" | "changed" | "retired") => {
    const node = (after.get(id) ?? before.get(id)) as GraphNode | undefined;
    return {
      id,
      change,
      kind: node?.kind ?? null,
      title: node?.title ?? id,
      collection: node === undefined ? null : collectionOf(node.kind),
      before: before.get(id) ?? null,
      after: after.get(id) ?? null,
    };
  };
  return [
    ...diff.addedIds.map((id) => entry(id, "added")),
    ...diff.changedIds.map((id) => entry(id, "changed")),
    ...diff.retiredIds.map((id) => entry(id, "retired")),
  ];
}

/** Sessions in the project's open rooms whose declared intent holds an affected task. */
async function sessionsOn(db: Db, projectId: string, taskIds: readonly string[]) {
  if (taskIds.length === 0) return [];
  const res = await db.query<{
    room_id: string;
    room_title: string;
    user_id: string;
    display_name: string;
    device_name: string;
    task_ids: string[];
  }>(
    `SELECT r.id AS room_id, r.title AS room_title, u.id AS user_id, u.display_name,
            d.name AS device_name, i.task_ids
       FROM collab_intents i
       JOIN collab_participants p ON p.id = i.participant_id AND p.state IN ('active', 'paused')
       JOIN collab_rooms r ON r.id = p.room_id AND r.state = 'open' AND r.pilot_project_id = $1
       JOIN pilot_memberships m ON m.id = p.member_id
       JOIN pilot_users u ON u.id = m.user_id
       JOIN pilot_devices d ON d.id = p.device_id
      WHERE i.task_ids && $2::text[]
      ORDER BY r.title, u.display_name`,
    [projectId, taskIds],
  );
  return res.rows.map((r) => ({
    roomId: r.room_id,
    roomTitle: r.room_title,
    person: { id: r.user_id, name: r.display_name },
    device: r.device_name,
    taskIds: r.task_ids.filter((t) => taskIds.includes(t)),
  }));
}

export function registerReviewRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/spec/proposals",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read");
      const res = await pool.query<ProposalRow>(
        `${PROPOSAL_SELECT} WHERE p.pilot_project_id = $1 ORDER BY p.created_at DESC, p.id LIMIT 200`,
        [access.projectId],
      );
      const who = await people(
        pool,
        res.rows.flatMap((r) => [
          r.submitted_by_user,
          ...(r.rejected_by === null ? [] : [r.rejected_by]),
        ]),
      );
      const current = await currentRevision(pool, access.projectId);
      return ok(reply, { proposals: res.rows.map((r) => summary(r, current, who)) });
    },
  );

  app.get<{ Params: { projectId: string; proposalId: string } }>(
    "/projects/:projectId/spec/proposals/:proposalId",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read");
      const proposalId = requireUuid(req.params.proposalId, "proposalId");
      const review = await reviewSpecProposal(pool, principalOf(access), {
        pilotProjectId: access.projectId,
        proposalId,
      }).catch((cause: unknown) => {
        throw specError(cause);
      });
      const row = (
        await pool.query<ProposalRow>(`${PROPOSAL_SELECT} WHERE p.id = $1`, [proposalId])
      ).rows[0] as ProposalRow;
      const who = await people(pool, [
        row.submitted_by_user,
        ...(row.rejected_by === null ? [] : [row.rejected_by]),
      ]);
      const base =
        review.base.revision === 0
          ? null
          : (await readApprovedSpec(pool, access.projectId, review.base.revision)).graph;
      return ok(reply, {
        proposal: {
          ...summary(row, review.currentRevision, who),
          currentRevision: review.currentRevision,
          stale: review.stale,
          approvable: review.approvable,
          proposalDigest: review.proposalDigest,
        },
        diff: review.diff,
        changes: changesOf(base, review.graph, review.diff),
        sessions: await sessionsOn(pool, access.projectId, review.diff.affectedTaskIds),
        diagnostics: review.diagnostics.map((d) => ({
          code: d.code,
          severity: d.severity,
          message: d.message,
          ids: d.ids,
        })),
        approver: await approverOf(pool, access.projectId),
        canDecide: can(access, "approval.decide"),
      });
    },
  );
}
