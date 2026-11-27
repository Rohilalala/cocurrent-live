import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  PILOT_NOTE_LIMITS,
  PILOT_PROPOSAL_LIMITS,
  type PilotAudience,
  type PilotProposalState,
  type PilotPublisherAuthority,
} from "@cocurrent/contracts";
import { assertKnowledgeOpen } from "../company/knowledge.js";
import { PilotError, invalid, notFound } from "./errors.js";
import {
  type NoteRow,
  NOTE_SELECT,
  bumpRevision,
  currentKnowledge,
  notePayload,
  parseAudience,
  requirePublish,
  resolveProjectActor,
  sessionNotes,
} from "./project-routes.js";
import {
  type PilotDeps,
  bodyObject,
  ok,
  recordActivity,
  rejectUnknown,
  requireString,
  requireUuid,
} from "./routes.js";
import { rollback } from "../pool.js";

/**
 * The proposal workflow.
 *
 * A proposal is a request, not approval state. Submission is open to any
 * current member from either credential kind; the review transition is a human
 * act in a signed-in browser and refuses a device credential. No request body
 * anywhere here carries a state or an approval flag.
 *
 * Publishing an accepted proposal writes a decision NOTE and marks the proposal
 * published in ONE transaction. It never rewrites the knowledge graph.
 */

interface ProposalRow {
  readonly id: string;
  readonly project_id: string;
  readonly state: PilotProposalState;
  readonly title: string;
  readonly requested_change: string;
  readonly rationale: string;
  readonly affected_source_refs: string[];
  readonly expected_impact: string | null;
  readonly unresolved_questions: string[];
  readonly author_id: string;
  readonly author_username: string;
  readonly author_member_id: string;
  readonly author_task_role: string;
  readonly submitted_via: "user" | "device";
  readonly created_at: Date;
  readonly base_context_revision: number;
  readonly base_knowledge_revision: number | null;
  readonly reviewer_id: string | null;
  readonly reviewer_username: string | null;
  readonly reviewed_at: Date | null;
  readonly reviewed_against_context_revision: number | null;
  readonly reviewed_against_knowledge_revision: number | null;
  readonly review_reason: string | null;
  readonly published_at: Date | null;
  readonly published_note_id: string | null;
  readonly published_context_revision: number | null;
}

interface ReviewRow {
  readonly id: string;
  readonly proposal_id: string;
  readonly reviewer_id: string;
  readonly reviewer_username: string;
  readonly reviewer_authority: PilotPublisherAuthority;
  readonly decision: "accept" | "reject";
  readonly reason: string | null;
  readonly reviewed_against_context_revision: number;
  readonly reviewed_against_knowledge_revision: number | null;
  readonly created_at: Date;
}

const PROPOSAL_SELECT = `
  SELECT p.id, p.project_id, p.state, p.title, p.requested_change, p.rationale,
         p.affected_source_refs, p.expected_impact, p.unresolved_questions,
         p.author_id, a.username AS author_username, p.author_member_id,
         p.author_task_role, p.submitted_via, p.created_at,
         p.base_context_revision, p.base_knowledge_revision,
         p.reviewer_id, r.username AS reviewer_username, p.reviewed_at,
         p.reviewed_against_context_revision, p.reviewed_against_knowledge_revision,
         p.review_reason, p.published_at, p.published_note_id, p.published_context_revision
    FROM pilot_proposals p
    JOIN pilot_users a ON a.id = p.author_id
    LEFT JOIN pilot_users r ON r.id = p.reviewer_id
   WHERE p.project_id = $1`;

function reviewPayload(r: ReviewRow): Record<string, unknown> {
  return {
    id: r.id,
    reviewerUserId: r.reviewer_id,
    reviewerUsername: r.reviewer_username,
    reviewerAuthority: r.reviewer_authority,
    decision: r.decision,
    reason: r.reason,
    reviewedAgainstContextRevision: r.reviewed_against_context_revision,
    reviewedAgainstKnowledgeRevision: r.reviewed_against_knowledge_revision,
    createdAt: r.created_at.toISOString(),
  };
}

function proposalPayload(p: ProposalRow, reviews: readonly ReviewRow[]): Record<string, unknown> {
  return {
    id: p.id,
    projectId: p.project_id,
    state: p.state,
    title: p.title,
    requestedChange: p.requested_change,
    rationale: p.rationale,
    affectedSourceRefs: p.affected_source_refs,
    expectedImpact: p.expected_impact,
    unresolvedQuestions: p.unresolved_questions,
    authorUserId: p.author_id,
    authorUsername: p.author_username,
    authorMemberId: p.author_member_id,
    authorTaskRole: p.author_task_role,
    submittedVia: p.submitted_via,
    createdAt: p.created_at.toISOString(),
    baseContextRevision: p.base_context_revision,
    baseKnowledgeRevision: p.base_knowledge_revision,
    reviewerUserId: p.reviewer_id,
    reviewerUsername: p.reviewer_username,
    reviewedAt: p.reviewed_at?.toISOString() ?? null,
    reviewedAgainstContextRevision: p.reviewed_against_context_revision,
    reviewedAgainstKnowledgeRevision: p.reviewed_against_knowledge_revision,
    reviewReason: p.review_reason,
    publishedAt: p.published_at?.toISOString() ?? null,
    publishedNoteId: p.published_note_id,
    publishedContextRevision: p.published_context_revision,
    reviews: reviews.map(reviewPayload),
  };
}

async function loadReviews(db: Pool | PoolClient, proposalId: string): Promise<ReviewRow[]> {
  const res = await db.query<ReviewRow>(
    `SELECT v.id, v.proposal_id, v.reviewer_id, u.username AS reviewer_username,
            v.reviewer_authority, v.decision, v.reason,
            v.reviewed_against_context_revision, v.reviewed_against_knowledge_revision,
            v.created_at
       FROM pilot_proposal_reviews v
       JOIN pilot_users u ON u.id = v.reviewer_id
      WHERE v.proposal_id = $1
      ORDER BY v.created_at, v.id`,
    [proposalId],
  );
  return res.rows;
}

/** Bounded list of short strings. Rejects the whole field on any bad entry. */
function boundedList(raw: unknown, field: string, maxEntries: number, maxChars: number): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw invalid(`${field} must be an array`);
  if (raw.length > maxEntries) throw invalid(`${field} exceeds ${String(maxEntries)} entries`);
  return raw.map((entry, i) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw invalid(`${field}[${String(i)}] must be a non-empty string`);
    }
    if (entry.length > maxChars) {
      throw invalid(`${field}[${String(i)}] exceeds ${String(maxChars)} characters`);
    }
    return entry.trim();
  });
}

/** Author, or any PM/Admin of the project. Anyone else gets NOT_FOUND. */
function mayRead(
  row: ProposalRow,
  actor: {
    userId: string;
    isProductAdmin: boolean;
    access: { membership: { authority: string } | null };
  },
): boolean {
  return (
    row.author_id === actor.userId ||
    actor.isProductAdmin ||
    actor.access.membership?.authority === "pm"
  );
}

export function registerProposalRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/proposals",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      // Either credential: a member may propose from the dashboard or from a
      // paired device. A device stays confined to its own project.
      const actor = await resolveProjectActor(deps, req, projectId, "either", true);
      const membership = actor.access.membership;
      if (membership === null) {
        throw new PilotError("FORBIDDEN", "only a current member of this project may propose");
      }
      // Viewers read only (docs/company-dashboard/SPEC.md §5 fixed rules).
      if (membership.authority === "viewer") {
        throw new PilotError("FORBIDDEN", "a viewer reads this project but does not propose");
      }
      await assertKnowledgeOpen(pool, projectId);
      const body = bodyObject(req);
      rejectUnknown(body, [
        "title",
        "requestedChange",
        "rationale",
        "affectedSourceRefs",
        "expectedImpact",
        "unresolvedQuestions",
      ]);
      const title = requireString(body, "title", PILOT_PROPOSAL_LIMITS.maxTitleChars);
      const requestedChange = requireString(
        body,
        "requestedChange",
        PILOT_PROPOSAL_LIMITS.maxRequestedChangeChars,
      );
      const rationale = requireString(body, "rationale", PILOT_PROPOSAL_LIMITS.maxRationaleChars);
      const affected = boundedList(
        body.affectedSourceRefs,
        "affectedSourceRefs",
        PILOT_PROPOSAL_LIMITS.maxAffectedSourceRefs,
        PILOT_PROPOSAL_LIMITS.maxSourceRefChars,
      );
      const questions = boundedList(
        body.unresolvedQuestions,
        "unresolvedQuestions",
        PILOT_PROPOSAL_LIMITS.maxUnresolvedQuestions,
        PILOT_PROPOSAL_LIMITS.maxUnresolvedQuestionChars,
      );
      let expectedImpact: string | null = null;
      if (body.expectedImpact !== undefined) {
        expectedImpact = requireString(
          body,
          "expectedImpact",
          PILOT_PROPOSAL_LIMITS.maxExpectedImpactChars,
        );
      }

      const knowledge = await currentKnowledge(pool, projectId);
      const id = randomUUID();
      await pool.query(
        `INSERT INTO pilot_proposals
           (id, project_id, title, requested_change, rationale, affected_source_refs,
            expected_impact, unresolved_questions, author_id, author_member_id,
            author_task_role, submitted_via, base_context_revision, base_knowledge_revision)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          id,
          projectId,
          title,
          requestedChange,
          rationale,
          affected,
          expectedImpact,
          questions,
          actor.userId,
          membership.memberId,
          membership.taskRole,
          actor.kind,
          actor.access.contextRevision,
          knowledge?.revision ?? null,
        ],
      );
      // Ids, counts and revisions only. The project feed must not leak proposal
      // text or source references to a member who may not read the proposal.
      await recordActivity(pool, {
        projectId,
        action: "proposal.submitted",
        actorKind: actor.kind,
        actorId: actor.kind === "device" ? (actor.deviceId ?? actor.userId) : actor.userId,
        actorLabel: actor.username,
        subjectRef: `proposal:${id}`,
        detail: { state: "pending", baseContextRevision: actor.access.contextRevision },
      });

      const saved = await pool.query<ProposalRow>(`${PROPOSAL_SELECT} AND p.id = $2`, [
        projectId,
        id,
      ]);
      const row = saved.rows[0];
      if (row === undefined) throw new PilotError("INTERNAL", "internal error");
      return ok(
        reply,
        {
          proposal: proposalPayload(row, []),
          note: null,
          contextRevision: actor.access.contextRevision,
        },
        201,
      );
    },
  );

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/proposals",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", false);
      const isReviewer = actor.isProductAdmin || actor.access.membership?.authority === "pm";
      const res = await pool.query<ProposalRow>(
        `${PROPOSAL_SELECT} AND ($2::boolean OR p.author_id = $3)
         ORDER BY p.created_at DESC, p.id`,
        [projectId, isReviewer, actor.userId],
      );
      const withReviews = await Promise.all(
        res.rows.map(async (row) => proposalPayload(row, await loadReviews(pool, row.id))),
      );
      return ok(reply, withReviews);
    },
  );

  app.get<{ Params: { projectId: string; proposalId: string } }>(
    "/projects/:projectId/proposals/:proposalId",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const proposalId = requireUuid(req.params.proposalId, "proposalId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", false);
      const res = await pool.query<ProposalRow>(`${PROPOSAL_SELECT} AND p.id = $2`, [
        projectId,
        proposalId,
      ]);
      const row = res.rows[0];
      if (row === undefined || !mayRead(row, actor)) throw notFound("no such proposal");
      return ok(reply, proposalPayload(row, await loadReviews(pool, proposalId)));
    },
  );

  /**
   * Review. Browser only: `resolveProjectActor(..., "browser", ...)` refuses a
   * bearer token outright, so a device cannot perform the human transition.
   *
   * Accepted on a `pending` proposal, and on an `accepted` one whose project has
   * moved on — the refreshed review. `published` and `rejected` are terminal.
   */
  app.post<{ Params: { projectId: string; proposalId: string } }>(
    "/projects/:projectId/proposals/:proposalId/review",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const proposalId = requireUuid(req.params.proposalId, "proposalId");
      const actor = await resolveProjectActor(deps, req, projectId, "browser", true);
      const authority = requirePublish(actor);
      const body = bodyObject(req);
      rejectUnknown(body, ["decision", "reason", "reviewedAgainstContextRevision"]);

      const decision = body.decision;
      if (decision !== "accept" && decision !== "reject") {
        throw invalid('decision must be "accept" or "reject"');
      }
      const reviewedAgainst = body.reviewedAgainstContextRevision;
      if (typeof reviewedAgainst !== "number" || !Number.isInteger(reviewedAgainst)) {
        throw invalid("reviewedAgainstContextRevision must be an integer");
      }
      let reason: string | null = null;
      if (body.reason !== undefined) {
        reason = requireString(body, "reason", PILOT_PROPOSAL_LIMITS.maxReviewReasonChars);
      }
      if (decision === "reject" && reason === null) {
        throw invalid("a rejection requires a reason");
      }

      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        // Lock the proposal, so two concurrent reviews serialise.
        const locked = await client.query<{ state: PilotProposalState }>(
          "SELECT state FROM pilot_proposals WHERE id = $1 AND project_id = $2 FOR UPDATE",
          [proposalId, projectId],
        );
        const state = locked.rows[0]?.state;
        if (state === undefined) throw notFound("no such proposal");
        if (state === "published" || state === "rejected") {
          throw new PilotError("CONFLICT", `a ${state} proposal cannot be reviewed again`);
        }

        const project = await client.query<{ context_revision: number }>(
          "SELECT context_revision FROM pilot_projects WHERE id = $1",
          [projectId],
        );
        const currentRevision = project.rows[0]?.context_revision ?? 0;
        if (reviewedAgainst !== currentRevision) {
          throw new PilotError("CONFLICT", "the project moved since you loaded this proposal", [
            `reviewedAgainstContextRevision ${String(reviewedAgainst)}, current ${String(currentRevision)}`,
            "reload the proposal and review the current state",
          ]);
        }
        const knowledge = await currentKnowledge(pool, projectId);
        const nextState: PilotProposalState = decision === "accept" ? "accepted" : "rejected";

        // Append the review; never overwrite an earlier reviewer's record.
        await client.query(
          `INSERT INTO pilot_proposal_reviews
             (id, proposal_id, reviewer_id, reviewer_authority, decision, reason,
              reviewed_against_context_revision, reviewed_against_knowledge_revision)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            randomUUID(),
            proposalId,
            actor.userId,
            authority,
            decision,
            reason,
            currentRevision,
            knowledge?.revision ?? null,
          ],
        );
        await client.query(
          `UPDATE pilot_proposals
              SET state = $2, reviewer_id = $3, reviewed_at = now(),
                  reviewed_against_context_revision = $4,
                  reviewed_against_knowledge_revision = $5, review_reason = $6
            WHERE id = $1`,
          [
            proposalId,
            nextState,
            actor.userId,
            currentRevision,
            knowledge?.revision ?? null,
            reason,
          ],
        );
        await client.query("COMMIT");

        await recordActivity(pool, {
          projectId,
          action: "proposal.reviewed",
          actorKind: "user",
          actorId: actor.userId,
          actorLabel: actor.username,
          subjectRef: `proposal:${proposalId}`,
          detail: { state: nextState, reviewedAgainstContextRevision: currentRevision },
        });
        const saved = await pool.query<ProposalRow>(`${PROPOSAL_SELECT} AND p.id = $2`, [
          projectId,
          proposalId,
        ]);
        const row = saved.rows[0];
        if (row === undefined) throw new PilotError("INTERNAL", "internal error");
        return ok(reply, {
          proposal: proposalPayload(row, await loadReviews(pool, proposalId)),
          note: null,
          contextRevision: currentRevision,
        });
      } catch (err) {
        broken = await rollback(client);
        throw err;
      } finally {
        client.release(broken);
      }
    },
  );

  /**
   * Publish an accepted proposal as a decision note.
   *
   * State change, note insert and revision bump are ONE transaction, so a
   * failed publication cannot leave a proposal marked published, and a second
   * concurrent click finds the state already published and gets CONFLICT.
   *
   * This route never refreshes a review. It only checks: if the project moved
   * since the review, a human must look again first.
   */
  app.post<{ Params: { projectId: string; proposalId: string } }>(
    "/projects/:projectId/proposals/:proposalId/publish",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const proposalId = requireUuid(req.params.proposalId, "proposalId");
      const actor = await resolveProjectActor(deps, req, projectId, "browser", true);
      const authority = requirePublish(actor);
      await assertKnowledgeOpen(pool, projectId);
      const body = bodyObject(req);
      rejectUnknown(body, ["note", "expectedContextRevision"]);

      const expected = body.expectedContextRevision;
      if (typeof expected !== "number" || !Number.isInteger(expected)) {
        throw invalid("expectedContextRevision must be an integer");
      }
      const noteInput = body.note;
      if (typeof noteInput !== "object" || noteInput === null || Array.isArray(noteInput)) {
        throw invalid("note is required");
      }
      const note = noteInput as Record<string, unknown>;
      rejectUnknown(note, ["title", "body", "audience"]);
      const noteTitle = requireString(note, "title", PILOT_NOTE_LIMITS.maxTitleChars);
      const noteBody = requireString(note, "body", PILOT_NOTE_LIMITS.maxBodyChars);
      const audience: PilotAudience = parseAudience(note.audience);

      const client = await pool.connect();
      let broken: Error | undefined;
      let answer: Record<string, unknown>;
      try {
        await client.query("BEGIN");
        const locked = await client.query<{
          state: PilotProposalState;
          reviewed_against_context_revision: number | null;
        }>(
          `SELECT state, reviewed_against_context_revision
             FROM pilot_proposals WHERE id = $1 AND project_id = $2 FOR UPDATE`,
          [proposalId, projectId],
        );
        const row = locked.rows[0];
        if (row === undefined) throw notFound("no such proposal");
        if (row.state !== "accepted") {
          throw new PilotError(
            "CONFLICT",
            `only an accepted proposal can be published; this one is ${row.state}`,
          );
        }

        const project = await client.query<{ context_revision: number }>(
          "SELECT context_revision FROM pilot_projects WHERE id = $1 FOR UPDATE",
          [projectId],
        );
        const currentRevision = project.rows[0]?.context_revision ?? 0;
        if (expected !== currentRevision) {
          throw new PilotError("CONFLICT", "the project moved since you loaded this proposal", [
            `expectedContextRevision ${String(expected)}, current ${String(currentRevision)}`,
          ]);
        }
        if (row.reviewed_against_context_revision !== currentRevision) {
          throw new PilotError("CONFLICT", "this proposal was reviewed against an older project", [
            `reviewed against ${String(row.reviewed_against_context_revision)}, current ${String(currentRevision)}`,
            "an explicit refreshed review is required before publication",
          ]);
        }

        const noteId = randomUUID();
        await client.query(
          `INSERT INTO pilot_notes
             (id, project_id, title, body, audience_kind, audience_role_keys,
              author_id, author_authority)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            noteId,
            projectId,
            noteTitle,
            noteBody,
            audience.kind,
            audience.kind === "roles" ? audience.roleKeys : [],
            actor.userId,
            authority,
          ],
        );
        const contextRevision = await bumpRevision(client, projectId);
        await client.query(
          `UPDATE pilot_proposals
              SET state = 'published', published_at = now(),
                  published_note_id = $2, published_context_revision = $3
            WHERE id = $1`,
          [proposalId, noteId, contextRevision],
        );
        await client.query("COMMIT");

        await recordActivity(pool, {
          projectId,
          action: "proposal.published",
          actorKind: "user",
          actorId: actor.userId,
          actorLabel: actor.username,
          subjectRef: `proposal:${proposalId}`,
          detail: { state: "published", contextRevision },
        });

        const saved = await pool.query<ProposalRow>(`${PROPOSAL_SELECT} AND p.id = $2`, [
          projectId,
          proposalId,
        ]);
        const savedNote = await pool.query<NoteRow>(`${NOTE_SELECT} AND n.id = $2`, [
          projectId,
          noteId,
        ]);
        const proposal = saved.rows[0];
        const written = savedNote.rows[0];
        if (proposal === undefined || written === undefined) {
          throw new PilotError("INTERNAL", "internal error");
        }
        answer = {
          proposal: proposalPayload(proposal, await loadReviews(pool, proposalId)),
          note: notePayload(written),
          contextRevision,
        };
      } catch (err) {
        broken = await rollback(client);
        throw err;
      } finally {
        client.release(broken);
      }
      // After the pooled client is back: the count opens its own snapshot.
      return ok(reply, {
        ...answer,
        sessionNotes: await sessionNotes(pool, deps.config, projectId),
      });
    },
  );
}
