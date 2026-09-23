import type { GraphNode, RequirementsGraph } from "@cocurrent/context";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  approveSpecProposal,
  readApprovedSpec,
  rejectSpecProposal,
  reviewSpecProposal,
} from "../collab/spec.js";
import { clearRateLimit, consumeRateLimit } from "../pilot/auth.js";
import { verifyPassword } from "../pilot/crypto.js";
import { PilotError, conflict, forbidden, invalid } from "../pilot/errors.js";
import {
  bodyObject,
  ok,
  recordActivity,
  rejectUnknown,
  requireUuid,
  type PilotDeps,
} from "../pilot/routes.js";
import { can, type Access } from "./access.js";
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

/**
 * The decider, re-checked: a signed-in human who is the project's approver, whose password is
 * right now. A slot whose holder is no longer a PM or engineer reads as no approver. Password
 * attempts share one budget per person (5 in 15 minutes), cleared by a correct one.
 */
async function requireDecider(pool: Db, access: Access, password: unknown): Promise<string> {
  if (access.actor.kind !== "user") {
    throw forbidden("approving and rejecting are human acts in the dashboard");
  }
  if (!can(access, "approval.decide")) {
    if ((await approverOf(pool, access.projectId)) === null) {
      throw new PilotError("CONFLICT", "this project has no approver", ["NO_DESIGNATED_LEAD"]);
    }
    throw forbidden("only the project's approver decides");
  }
  if (typeof password !== "string" || password === "") throw invalid("password is required");
  const userId = access.actor.userId;
  const bucket = `decide:${userId}`;
  await consumeRateLimit(pool, bucket, 5, 900, 900, "too many password attempts; try again later");
  const res = await pool.query<{ password_hash: string }>(
    "SELECT password_hash FROM pilot_users WHERE id = $1 AND disabled_at IS NULL",
    [userId],
  );
  const hash = res.rows[0]?.password_hash;
  // A wrong password is FORBIDDEN, not UNAUTHENTICATED: the session is still valid.
  if (hash === undefined || !(await verifyPassword(password, hash))) {
    throw forbidden("the password is incorrect");
  }
  await clearRateLimit(pool, bucket);
  return userId;
}

async function actorLabel(pool: Db, access: Access): Promise<string> {
  const res = await pool.query<{ username: string }>(
    "SELECT username FROM pilot_users WHERE id = $1",
    [access.actor.userId],
  );
  return res.rows[0]?.username ?? "unknown";
}

async function logDecision(
  pool: Db,
  access: Access,
  action: string,
  proposalId: string,
  detail: Record<string, string | number>,
) {
  await recordActivity(pool, {
    projectId: access.projectId,
    action,
    actorKind: access.actor.kind,
    actorId: access.actor.kind === "device" ? access.actor.deviceId : access.actor.userId,
    actorLabel: await actorLabel(pool, access),
    subjectRef: `spec:proposal:${proposalId}`,
    detail,
  });
}

type ProposalRoute = { Params: { projectId: string; proposalId: string } };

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

  const decisionContext = async (req: FastifyRequest<ProposalRoute>) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read", true);
    return { access, proposalId: requireUuid(req.params.proposalId, "proposalId") };
  };

  app.post<ProposalRoute>(
    "/projects/:projectId/spec/proposals/:proposalId/approve",
    async (req, reply) => {
      const { access, proposalId } = await decisionContext(req);
      const body = bodyObject(req);
      rejectUnknown(body, ["expectedProposalDigest", "expectedRevision", "password"]);
      const userId = await requireDecider(pool, access, body.password);
      const result = await approveSpecProposal(
        pool,
        { kind: "user", userId },
        {
          pilotProjectId: access.projectId,
          proposalId,
          expectedProposalDigest: body.expectedProposalDigest,
          expectedRevision: body.expectedRevision,
        },
        {
          surface: "browser",
          sessionId: access.actor.kind === "user" ? access.actor.sessionId : "",
        },
      ).catch((cause: unknown) => {
        throw specError(cause);
      });
      if (!result.replayed) {
        await logDecision(pool, access, "spec.approved", proposalId, { revision: result.revision });
      }
      return ok(reply, result);
    },
  );

  app.post<ProposalRoute>(
    "/projects/:projectId/spec/proposals/:proposalId/reject",
    async (req, reply) => {
      const { access, proposalId } = await decisionContext(req);
      const body = bodyObject(req);
      rejectUnknown(body, ["expectedProposalDigest", "reason", "password"]);
      if (typeof body.reason !== "string" || body.reason.trim() === "")
        throw invalid("reason is required");
      const userId = await requireDecider(pool, access, body.password);
      const result = await rejectSpecProposal(
        pool,
        { kind: "user", userId },
        {
          pilotProjectId: access.projectId,
          proposalId,
          expectedProposalDigest: body.expectedProposalDigest,
          reason: body.reason,
        },
      ).catch((cause: unknown) => {
        throw specError(cause);
      });
      await logDecision(pool, access, "spec.rejected", proposalId, {});
      return ok(reply, result);
    },
  );

  /** A session or a person asks the approver to look: the digest to bind and where to look. */
  app.post<ProposalRoute>(
    "/projects/:projectId/spec/proposals/:proposalId/request-approval",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "approval.request", true);
      const proposalId = requireUuid(req.params.proposalId, "proposalId");
      rejectUnknown(req.body === undefined || req.body === null ? {} : bodyObject(req), []);
      const res = await pool.query<{ state: string; proposal_digest: string }>(
        "SELECT state, proposal_digest FROM collab_spec_proposals WHERE id = $1 AND pilot_project_id = $2",
        [proposalId, access.projectId],
      );
      const row = res.rows[0];
      if (row === undefined) throw new PilotError("NOT_FOUND", "no such proposal");
      if (row.state !== "pending") throw conflict(`this proposal is ${row.state}`);
      await logDecision(pool, access, "spec.approval_requested", proposalId, {});
      return ok(reply, {
        proposalId,
        proposalDigest: row.proposal_digest,
        link: `/p/${access.projectId}/review/${proposalId}`,
        approver: await approverOf(pool, access.projectId),
      });
    },
  );
}
