import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  canonicalHash,
  checkProfileDigest,
  describeIssues,
  GraphContentError,
  graphContentHash,
  validateCheckProfile,
  validateRequirementsGraph,
  type CheckProfile,
  type DataSpecReview,
} from "@cocurrent/contracts";
import {
  computeImpact,
  diffGraphs,
  ImpactInputError,
  validateProposal,
  type Diagnostic,
  type GraphDiff,
  type ImpactResult,
  type RequirementsGraph,
  type SourceManifest,
  type ValidationResult,
} from "@cocurrent/context";
import { appendEvent } from "./events.js";
import { rollback } from "../pool.js";

/**
 * Approved specification and check-profile stores, proposal review reads and the approval
 * transaction (docs/mcp-collaboration/PLAN.md §7.11, M2).
 *
 * Authority comes from two facts only: the principal the server's OWN authentication produced,
 * and the stored designated-lead relationship. No input field can assert approval, a role or a
 * lead; unknown input fields are refused. The human approves or rejects in the company dashboard
 * with a password re-check (docs/company-dashboard/SPEC.md D2, closing HD-D); nothing here writes
 * a lead row.
 *
 * Approved specification is separate from published pilot knowledge: nothing here reads or
 * writes pilot knowledge, notes or `context_revision`.
 */

type Queryable = { query: Pool["query"] };

/**
 * A server-authenticated principal. `user` is a signed-in human as the (future) approval surface
 * resolves it; `device` is a paired device as `requireDevice` resolves it. Never built from
 * request fields.
 */
export type SpecPrincipal =
  | { readonly kind: "user"; readonly userId: string }
  | {
      readonly kind: "device";
      readonly deviceId: string;
      readonly userId: string;
      readonly projectId: string;
    };

export type SpecRefusalCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "NO_DESIGNATED_LEAD"
  | "REVISION_CONFLICT"
  | "DIGEST_MISMATCH"
  | "PROPOSAL_NOT_PENDING"
  | "NOT_APPROVABLE"
  | "INTEGRITY_FAILURE";

export class SpecRefusal extends Error {
  readonly code: SpecRefusalCode;
  readonly details: readonly string[];
  constructor(code: SpecRefusalCode, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "SpecRefusal";
    this.code = code;
    this.details = details;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;

/** The text project id an approved graph carries for a pilot project (UUIDs may start with a digit). */
export function specProjectId(pilotProjectId: string): string {
  return `pp.${pilotProjectId}`;
}

/** Exactly these fields: an extra `approved`, `role` or `lead` is refused, never ignored. */
function exactInput(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new SpecRefusal("INVALID_INPUT", "input must be an object");
  }
  const record = input as Record<string, unknown>;
  const extra = Object.keys(record).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !Object.hasOwn(record, k));
  if (extra.length > 0 || missing.length > 0) {
    throw new SpecRefusal("INVALID_INPUT", "input fields do not match the operation", [
      ...extra.map((k) => `unknown field ${k}`),
      ...missing.map((k) => `missing field ${k}`),
    ]);
  }
  return record;
}

function uuidOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new SpecRefusal("INVALID_INPUT", `${key} must be a UUID`);
  }
  return value;
}

function digestOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || !DIGEST.test(value)) {
    throw new SpecRefusal("INVALID_INPUT", `${key} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function revisionOf(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new SpecRefusal("INVALID_INPUT", `${key} must be a non-negative integer`);
  }
  return value;
}

/** What an approval binds: the graph content, the prepared source facts and the base. */
function proposalDigestOf(
  graphHash: string,
  sourceManifestHash: string,
  baseRevision: number,
): string {
  return canonicalHash({ baseRevision, graphHash, sourceManifestHash });
}

function isSourceManifest(value: unknown): value is SourceManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { entries } = value as { entries?: unknown };
  if (!Array.isArray(entries) || Object.keys(value).length !== 1) return false;
  return entries.every(
    (e: unknown) =>
      typeof e === "object" &&
      e !== null &&
      typeof (e as { id?: unknown }).id === "string" &&
      typeof (e as { path?: unknown }).path === "string" &&
      typeof (e as { sha256?: unknown }).sha256 === "string" &&
      Array.isArray((e as { anchors?: unknown }).anchors) &&
      (e as { anchors: unknown[] }).anchors.every((a) => typeof a === "string"),
  );
}

/** Membership is re-read on every call; a device may act only within its own project. */
async function requireMember(
  db: Queryable,
  principal: SpecPrincipal,
  pilotProjectId: string,
): Promise<void> {
  if (principal.kind === "device" && principal.projectId !== pilotProjectId) {
    throw new SpecRefusal("NOT_FOUND", "no such project");
  }
  const res = await db.query(
    "SELECT 1 FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
    [pilotProjectId, principal.userId],
  );
  // Non-members cannot learn whether the project exists.
  if (res.rowCount === 0) throw new SpecRefusal("NOT_FOUND", "no such project");
}

async function currentRevision(db: Queryable, pilotProjectId: string): Promise<number> {
  const res = await db.query<{ revision: number | null }>(
    "SELECT max(revision) AS revision FROM collab_spec_revisions WHERE pilot_project_id = $1",
    [pilotProjectId],
  );
  return res.rows[0]?.revision ?? 0;
}

interface StoredContent {
  readonly graph: unknown;
  readonly graph_hash: string;
  readonly source_manifest: unknown;
  readonly source_manifest_hash: string;
  readonly proposal_digest: string;
  readonly base_revision: number;
}

/** Re-hash stored content: a stored digest is a claim until the bytes still produce it. */
function verifyStored(row: StoredContent, what: string): void {
  let graphHash: string;
  try {
    graphHash = graphContentHash(row.graph);
  } catch {
    throw new SpecRefusal("INTEGRITY_FAILURE", `${what} no longer holds a valid graph`);
  }
  const manifestHash = canonicalHash(row.source_manifest);
  if (
    graphHash !== row.graph_hash ||
    manifestHash !== row.source_manifest_hash ||
    proposalDigestOf(graphHash, manifestHash, row.base_revision) !== row.proposal_digest
  ) {
    throw new SpecRefusal("INTEGRITY_FAILURE", `${what} does not match its recorded digests`);
  }
}

export interface ApprovedSpec {
  readonly revision: number;
  readonly graph: RequirementsGraph;
  readonly graphHash: string;
  readonly sourceManifestHash: string;
  readonly proposalDigest: string;
  readonly approvedByUser: string;
}

/**
 * One approved revision, re-hashed on every read. Server-internal: callers authorize the reader.
 */
export async function readApprovedSpec(
  db: Queryable,
  pilotProjectId: string,
  revision: number,
): Promise<ApprovedSpec> {
  const res = await db.query<StoredContent & { revision: number; approved_by_user: string }>(
    `SELECT revision, graph, graph_hash, source_manifest, source_manifest_hash, proposal_digest,
            revision - 1 AS base_revision, approved_by_user
       FROM collab_spec_revisions WHERE pilot_project_id = $1 AND revision = $2`,
    [pilotProjectId, revision],
  );
  const row = res.rows[0];
  if (row === undefined) throw new SpecRefusal("NOT_FOUND", "no such approved revision");
  verifyStored(row, `approved revision ${String(revision)}`);
  return {
    revision: row.revision,
    graph: row.graph as RequirementsGraph,
    graphHash: row.graph_hash,
    sourceManifestHash: row.source_manifest_hash,
    proposalDigest: row.proposal_digest,
    approvedByUser: row.approved_by_user,
  };
}

/** The approved revision a proposal was authored against; revision 0 has no graph. */
interface Base {
  readonly revision: number;
  readonly graph: RequirementsGraph | null;
  readonly graphHash: string | null;
}

async function baseOf(db: Queryable, pilotProjectId: string, baseRevision: number): Promise<Base> {
  if (baseRevision === 0) return { revision: 0, graph: null, graphHash: null };
  const approved = await readApprovedSpec(db, pilotProjectId, baseRevision);
  return { revision: approved.revision, graph: approved.graph, graphHash: approved.graphHash };
}

/** Full validation, including update identity against the base and its revision number. */
function validateAgainst(graph: unknown, base: Base, manifest: SourceManifest): ValidationResult {
  return validateProposal(graph, base.graph, manifest, base.graph === null ? null : base.revision);
}

/** Revision 0 holds nothing: an initial proposal's diff adds every record. */
export function emptyGraph(projectId: string): RequirementsGraph {
  return {
    schemaVersion: "0.2.0",
    projectId,
    baseRevision: 0,
    sources: [],
    nodes: [],
    edges: [],
    retiredIds: [],
    openQuestions: [],
    assumptions: [],
  };
}

/**
 * The review diff: `diffGraphs` and `computeImpact` against a base graph (null: revision 0),
 * summarized in the shared `Diff` shape. `changedIds` also carries the endpoints of changed edges,
 * so an edge-only change stays visible; added and newly retired IDs are listed only where they
 * belong. Drafts show the same diff their proposal's review will.
 */
export function diffForReview(
  previousGraph: RequirementsGraph | null,
  graph: RequirementsGraph,
): { diff: DataSpecReview["diff"]; graphDiff: GraphDiff; impact: ImpactResult } {
  const previous = previousGraph ?? emptyGraph(graph.projectId);
  const graphDiff = diffGraphs(previous, graph);
  const impact = computeImpact(previous, graph);
  const alreadyRetired = new Set(previous.retiredIds);
  const retiredIds = graph.retiredIds.filter((id) => !alreadyRetired.has(id)).toSorted();
  const listed = new Set([...graphDiff.addedNodeIds, ...retiredIds]);
  return {
    diff: {
      addedIds: graphDiff.addedNodeIds,
      changedIds: impact.changedIds.filter((id) => !listed.has(id)),
      retiredIds,
      affectedTaskIds: impact.affectedTaskIds,
    },
    graphDiff,
    impact,
  };
}

function diffAgainst(
  base: Base,
  graph: RequirementsGraph,
): { diff: DataSpecReview["diff"]; graphDiff: GraphDiff; impact: ImpactResult } {
  return diffForReview(base.graph, graph);
}

const diagnosticCodes = (diagnostics: readonly { code: string }[]): string[] =>
  [...new Set(diagnostics.map((d) => d.code))].toSorted();

/** `db` may be a client inside the caller's transaction (a draft's submit, under its row lock). */
export async function proposeSpec(
  pool: Queryable,
  principal: SpecPrincipal,
  input: unknown,
): Promise<{
  proposalId: string;
  graphHash: string;
  proposalDigest: string;
  baseRevision: number;
  approvable: boolean;
  diagnostics: string[];
}> {
  const record = exactInput(input, ["pilotProjectId", "graph", "sourceManifest"]);
  const pilotProjectId = uuidOf(record, "pilotProjectId");
  await requireMember(pool, principal, pilotProjectId);

  const shape = validateRequirementsGraph(record.graph);
  if (!shape.ok)
    throw new SpecRefusal(
      "INVALID_INPUT",
      "the graph does not match the schema",
      describeIssues(shape.issues),
    );
  const graph = record.graph as RequirementsGraph;
  if (graph.projectId !== specProjectId(pilotProjectId)) {
    throw new SpecRefusal("INVALID_INPUT", "the graph is addressed to another project");
  }
  if (!isSourceManifest(record.sourceManifest)) {
    throw new SpecRefusal(
      "INVALID_INPUT",
      "sourceManifest must be the prepared { entries } record",
    );
  }
  const sourceManifest = record.sourceManifest;
  const current = await currentRevision(pool, pilotProjectId);
  if (graph.baseRevision > current) {
    throw new SpecRefusal(
      "INVALID_INPUT",
      `baseRevision ${String(graph.baseRevision)} is ahead of approved revision ${String(current)}`,
    );
  }
  const base = await baseOf(pool, pilotProjectId, graph.baseRevision);
  // A proposal whose identity is ambiguous has no reviewable diff or content hash; refuse it
  // instead of storing something no lead can review.
  let graphHash: string;
  try {
    diffGraphs(base.graph ?? emptyGraph(graph.projectId), graph);
    graphHash = graphContentHash(graph);
  } catch (cause) {
    if (cause instanceof ImpactInputError || cause instanceof GraphContentError) {
      throw new SpecRefusal("INVALID_INPUT", "the graph has no unambiguous identity", [
        cause.message,
      ]);
    }
    throw cause;
  }
  const sourceManifestHash = canonicalHash(sourceManifest);
  const proposalDigest = proposalDigestOf(graphHash, sourceManifestHash, graph.baseRevision);
  const validation = validateAgainst(graph, base, sourceManifest);

  const proposalId = randomUUID();
  await pool.query(
    `INSERT INTO collab_spec_proposals
       (id, pilot_project_id, base_revision, graph, graph_hash, source_manifest, source_manifest_hash,
        proposal_digest, submitted_by_user, submitted_via, submitted_device_id)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8, $9, $10, $11)`,
    [
      proposalId,
      pilotProjectId,
      graph.baseRevision,
      JSON.stringify(graph),
      graphHash,
      JSON.stringify(sourceManifest),
      sourceManifestHash,
      proposalDigest,
      principal.userId,
      principal.kind,
      principal.kind === "device" ? principal.deviceId : null,
    ],
  );
  return {
    proposalId,
    graphHash,
    proposalDigest,
    baseRevision: graph.baseRevision,
    approvable: validation.approvable,
    diagnostics: diagnosticCodes(validation.diagnostics),
  };
}

export interface SpecReview {
  readonly proposalId: string;
  readonly state: string;
  readonly baseRevision: number;
  readonly currentRevision: number;
  readonly stale: boolean;
  /** Pending, based on the current revision and valid: the only case approval can succeed. */
  readonly approvable: boolean;
  /** The digest `approveSpecProposal` binds as `expectedProposalDigest`. */
  readonly proposalDigest: string;
  readonly graphHash: string;
  /** The immutable stored graph, re-hashed before it is returned. */
  readonly graph: RequirementsGraph;
  /** The prepared source facts the proposal was validated against. */
  readonly source: { readonly manifest: SourceManifest; readonly manifestHash: string };
  /** The approved revision this proposal was authored against (0: none). */
  readonly base: { readonly revision: number; readonly graphHash: string | null };
  readonly diff: DataSpecReview["diff"];
  readonly graphDiff: GraphDiff;
  readonly impact: ImpactResult;
  readonly openQuestions: RequirementsGraph["openQuestions"];
  readonly assumptions: RequirementsGraph["assumptions"];
  readonly diagnostics: readonly Diagnostic[];
  /** The same review in the shared `spec.review` data shape (specs/protocol.schema.json). */
  readonly wire: DataSpecReview;
}

/**
 * Review read: the proposal as stored, re-hashed, with validation, diff and impact recomputed
 * against its own base revision. Readable by every member of the project (the dashboard's review
 * list); anyone else gets NOT_FOUND. One snapshot, so `stale`, `currentRevision` and the base
 * describe one moment.
 */
export async function reviewSpecProposal(
  pool: Pool,
  principal: SpecPrincipal,
  input: unknown,
): Promise<SpecReview> {
  const record = exactInput(input, ["pilotProjectId", "proposalId"]);
  const pilotProjectId = uuidOf(record, "pilotProjectId");
  const proposalId = uuidOf(record, "proposalId");
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await requireMember(client, principal, pilotProjectId);
    const res = await client.query<StoredContent & { state: string }>(
      `SELECT graph, graph_hash, source_manifest, source_manifest_hash, proposal_digest, base_revision,
              state
         FROM collab_spec_proposals WHERE id = $1 AND pilot_project_id = $2`,
      [proposalId, pilotProjectId],
    );
    const row = res.rows[0];
    if (row === undefined) throw new SpecRefusal("NOT_FOUND", "no such proposal");
    verifyStored(row, "the proposal");
    const graph = row.graph as RequirementsGraph;
    const manifest = row.source_manifest as SourceManifest;
    const current = await currentRevision(client, pilotProjectId);
    const base = await baseOf(client, pilotProjectId, row.base_revision);
    const validation = validateAgainst(graph, base, manifest);
    let compared: ReturnType<typeof diffAgainst>;
    try {
      compared = diffAgainst(base, graph);
    } catch (cause) {
      if (!(cause instanceof ImpactInputError)) throw cause;
      throw new SpecRefusal(
        "INTEGRITY_FAILURE",
        "the stored proposal cannot be compared with its base",
      );
    }
    await client.query("COMMIT");
    const stale = row.base_revision !== current;
    return {
      proposalId,
      state: row.state,
      baseRevision: row.base_revision,
      currentRevision: current,
      stale,
      approvable: row.state === "pending" && !stale && validation.approvable,
      proposalDigest: row.proposal_digest,
      graphHash: row.graph_hash,
      graph,
      source: { manifest, manifestHash: row.source_manifest_hash },
      base: { revision: base.revision, graphHash: base.graphHash },
      diff: compared.diff,
      graphDiff: compared.graphDiff,
      impact: compared.impact,
      openQuestions: graph.openQuestions,
      assumptions: graph.assumptions,
      diagnostics: validation.diagnostics,
      wire: {
        // Registry identifiers must start with a letter; a bare UUID may not (PLAN §5).
        proposalId: `sp.${proposalId}`,
        proposalHash: row.proposal_digest,
        baseRevision: row.base_revision,
        diff: compared.diff,
        graph: graph as DataSpecReview["graph"],
        diagnostics: validation.diagnostics.map((d) => ({
          code: d.code,
          path: d.path,
          message: d.message,
          blocking: d.severity === "error",
          affectedIds: d.ids,
        })),
      },
    };
  } catch (cause) {
    broken = await rollback(client);
    throw cause;
  } finally {
    client.release(broken);
  }
}

/** Lock the project's designated-lead row: the single lock every approval in a project takes first. */
async function lockDesignatedLead(db: PoolClient, pilotProjectId: string): Promise<string> {
  const res = await db.query<{ lead_user_id: string }>(
    "SELECT lead_user_id FROM collab_project_leads WHERE pilot_project_id = $1 FOR UPDATE",
    [pilotProjectId],
  );
  const lead = res.rows[0]?.lead_user_id;
  if (lead === undefined) {
    throw new SpecRefusal(
      "NO_DESIGNATED_LEAD",
      "this project has no designated lead; nothing can be approved",
    );
  }
  return lead;
}

/** Only the stored designated lead, still a PM or engineer of the project (D3), acting as a human. */
async function authorizeLead(
  db: PoolClient,
  principal: SpecPrincipal,
  leadUserId: string,
  pilotProjectId: string,
): Promise<void> {
  if (principal.userId !== leadUserId) {
    throw new SpecRefusal("FORBIDDEN", "only the project's designated lead may approve");
  }
  const member = await db.query<{ authority: string }>(
    "SELECT authority FROM pilot_memberships WHERE project_id = $1 AND user_id = $2 FOR SHARE",
    [pilotProjectId, leadUserId],
  );
  const authority = member.rows[0]?.authority;
  if (authority === undefined) {
    throw new SpecRefusal("FORBIDDEN", "the designated lead is no longer a member of this project");
  }
  if (authority !== "pm" && authority !== "member") {
    throw new SpecRefusal("FORBIDDEN", "the approver must be a PM or engineer of this project");
  }
}

function refuseDevice(
  principal: SpecPrincipal,
): asserts principal is { kind: "user"; userId: string } {
  if (principal.kind !== "user") {
    throw new SpecRefusal(
      "FORBIDDEN",
      "a paired device cannot approve; approval is a human act of the designated lead",
    );
  }
}

async function inApproval<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    broken = await rollback(client);
    throw cause;
  } finally {
    client.release(broken);
  }
}

/**
 * Approve one proposal as revision N+1 and advance every open room of the project, in ONE
 * transaction on ONE client. Lock order: designated-lead row, proposal row, then the project's
 * open room rows by id. Any failure rolls back the revision, the proposal state, every room and
 * every event together. An exact retry by the same lead returns the recorded approval
 * (`replayed: true`) and writes nothing, after re-hashing both the proposal and the approved
 * revision it became; `revision` is that recorded revision, `currentRevision` the project's now.
 */
/** Where a human approval was made, from the server's own session; stored with the revision. */
export interface ApprovalSurface {
  readonly surface: "browser";
  readonly sessionId: string;
}

export async function approveSpecProposal(
  pool: Pool,
  principal: SpecPrincipal,
  input: unknown,
  approval?: ApprovalSurface,
): Promise<{
  /** The revision THIS proposal became; on a replay, possibly older than `currentRevision`. */
  revision: number;
  currentRevision: number;
  graphHash: string;
  proposalDigest: string;
  roomsAdvanced: string[];
  replayed: boolean;
}> {
  const record = exactInput(input, [
    "pilotProjectId",
    "proposalId",
    "expectedProposalDigest",
    "expectedRevision",
  ]);
  const pilotProjectId = uuidOf(record, "pilotProjectId");
  const proposalId = uuidOf(record, "proposalId");
  const expectedDigest = digestOf(record, "expectedProposalDigest");
  const expectedRevision = revisionOf(record, "expectedRevision");
  refuseDevice(principal);

  return inApproval(pool, async (db) => {
    const leadUserId = await lockDesignatedLead(db, pilotProjectId);
    await authorizeLead(db, principal, leadUserId, pilotProjectId);

    const found = await db.query<StoredContent & { state: string }>(
      `SELECT graph, graph_hash, source_manifest, source_manifest_hash, proposal_digest, base_revision, state
         FROM collab_spec_proposals WHERE id = $1 AND pilot_project_id = $2 FOR UPDATE`,
      [proposalId, pilotProjectId],
    );
    const proposal = found.rows[0];
    if (proposal === undefined)
      throw new SpecRefusal("NOT_FOUND", "no such proposal in this project");
    // Every path, a replay included, answers only for content that still matches its digests.
    verifyStored(proposal, "the proposal");

    if (proposal.state === "approved") {
      const prior = await db.query<{ revision: number }>(
        "SELECT revision FROM collab_spec_revisions WHERE proposal_id = $1",
        [proposalId],
      );
      const recorded = prior.rows[0];
      if (recorded === undefined) {
        throw new SpecRefusal("INTEGRITY_FAILURE", "an approved proposal has no approved revision");
      }
      const approved = await readApprovedSpec(db, pilotProjectId, recorded.revision);
      if (
        approved.proposalDigest !== proposal.proposal_digest ||
        approved.graphHash !== proposal.graph_hash
      ) {
        throw new SpecRefusal(
          "INTEGRITY_FAILURE",
          "the approved revision does not hold this proposal's content",
        );
      }
      if (
        expectedDigest === proposal.proposal_digest &&
        expectedRevision === approved.revision - 1 &&
        approved.approvedByUser === principal.userId
      ) {
        return {
          revision: approved.revision,
          currentRevision: await currentRevision(db, pilotProjectId),
          graphHash: approved.graphHash,
          proposalDigest: approved.proposalDigest,
          roomsAdvanced: [],
          replayed: true,
        };
      }
    }
    if (proposal.state !== "pending") {
      throw new SpecRefusal("PROPOSAL_NOT_PENDING", `this proposal is ${proposal.state}`);
    }
    if (expectedDigest !== proposal.proposal_digest) {
      throw new SpecRefusal("DIGEST_MISMATCH", "the proposal is not the one that was reviewed");
    }
    const current = await currentRevision(db, pilotProjectId);
    if (expectedRevision !== current || proposal.base_revision !== current) {
      throw new SpecRefusal("REVISION_CONFLICT", "the approved revision moved", [
        `current approved revision ${String(current)}`,
        `expected ${String(expectedRevision)}`,
        `proposal based on ${String(proposal.base_revision)}`,
      ]);
    }
    const validation = validateAgainst(
      proposal.graph,
      await baseOf(db, pilotProjectId, current),
      proposal.source_manifest as SourceManifest,
    );
    if (!validation.approvable) {
      throw new SpecRefusal(
        "NOT_APPROVABLE",
        "the proposal is not approvable",
        diagnosticCodes(validation.diagnostics),
      );
    }

    const revision = current + 1;
    await db.query(
      `INSERT INTO collab_spec_revisions
         (pilot_project_id, revision, proposal_id, graph, graph_hash, source_manifest,
          source_manifest_hash, proposal_digest, approved_by_user, approval_surface,
          approval_session_id)
       SELECT pilot_project_id, $2, id, graph, graph_hash, source_manifest, source_manifest_hash,
              proposal_digest, $3, $4, $5
         FROM collab_spec_proposals WHERE id = $1`,
      [
        proposalId,
        revision,
        principal.userId,
        approval?.surface ?? null,
        approval?.sessionId ?? null,
      ],
    );
    await db.query("UPDATE collab_spec_proposals SET state = 'approved' WHERE id = $1", [
      proposalId,
    ]);

    const rooms = await db.query<{ id: string }>(
      `SELECT id FROM collab_rooms WHERE pilot_project_id = $1 AND state = 'open' ORDER BY id FOR UPDATE`,
      [pilotProjectId],
    );
    for (const { id } of rooms.rows) {
      await db.query(
        "UPDATE collab_rooms SET spec_revision = $2, revision = revision + 1 WHERE id = $1",
        [id, revision],
      );
      // The wire subject id is everything after the first colon and must match the Event schema's
      // id pattern (no colon), or every companion's event page fails from here on (rehearsal 3).
      await appendEvent(db, id, {
        type: "spec.approved",
        audience: { kind: "all" },
        subjectRef: `spec:rev.${String(revision)}`,
        revision,
        summary: `Specification revision ${String(revision)} approved`,
        payload: { specRevision: revision, graphHash: proposal.graph_hash },
      });
      await appendEvent(db, id, {
        type: "context.stale",
        audience: { kind: "all" },
        subjectRef: `spec:rev.${String(revision)}`,
        revision,
        summary: "Context built on an earlier specification revision is stale",
        payload: { specRevision: revision },
      });
    }
    return {
      revision,
      currentRevision: revision,
      graphHash: proposal.graph_hash,
      proposalDigest: proposal.proposal_digest,
      roomsAdvanced: rooms.rows.map((r) => r.id),
      replayed: false,
    };
  });
}

const MAX_REJECTION_REASON = 2000;

/**
 * Reject one pending proposal, as the designated approver, with a reason. Same transaction style
 * and lock order as approval (lead row, the approver's membership, the proposal row); the digest
 * binds the rejection to the proposal that was reviewed. A rejected proposal is never approvable.
 */
export async function rejectSpecProposal(
  pool: Pool,
  principal: SpecPrincipal,
  input: unknown,
): Promise<{ proposalId: string; state: "rejected" }> {
  const record = exactInput(input, [
    "pilotProjectId",
    "proposalId",
    "expectedProposalDigest",
    "reason",
  ]);
  const pilotProjectId = uuidOf(record, "pilotProjectId");
  const proposalId = uuidOf(record, "proposalId");
  const expectedDigest = digestOf(record, "expectedProposalDigest");
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";
  if (reason === "" || [...reason].length > MAX_REJECTION_REASON) {
    throw new SpecRefusal(
      "INVALID_INPUT",
      `reason must be 1 to ${String(MAX_REJECTION_REASON)} characters`,
    );
  }
  refuseDevice(principal);

  return inApproval(pool, async (db) => {
    await requireMember(db, principal, pilotProjectId);
    const leadUserId = await lockDesignatedLead(db, pilotProjectId);
    await authorizeLead(db, principal, leadUserId, pilotProjectId);
    const found = await db.query<StoredContent & { state: string }>(
      `SELECT graph, graph_hash, source_manifest, source_manifest_hash, proposal_digest, base_revision, state
         FROM collab_spec_proposals WHERE id = $1 AND pilot_project_id = $2 FOR UPDATE`,
      [proposalId, pilotProjectId],
    );
    const proposal = found.rows[0];
    if (proposal === undefined)
      throw new SpecRefusal("NOT_FOUND", "no such proposal in this project");
    verifyStored(proposal, "the proposal");
    if (proposal.state !== "pending") {
      throw new SpecRefusal("PROPOSAL_NOT_PENDING", `this proposal is ${proposal.state}`);
    }
    if (expectedDigest !== proposal.proposal_digest) {
      throw new SpecRefusal("DIGEST_MISMATCH", "the proposal is not the one that was reviewed");
    }
    await db.query(
      `UPDATE collab_spec_proposals
          SET state = 'rejected', rejected_by = $2, rejected_at = now(), rejection_reason = $3
        WHERE id = $1`,
      [proposalId, principal.userId, reason],
    );
    return { proposalId, state: "rejected" as const };
  });
}

export async function proposeCheckProfile(
  pool: Pool,
  principal: SpecPrincipal,
  input: unknown,
): Promise<{ profileId: string; profileDigest: string }> {
  const record = exactInput(input, ["pilotProjectId", "profile"]);
  const pilotProjectId = uuidOf(record, "pilotProjectId");
  await requireMember(pool, principal, pilotProjectId);
  const shape = validateCheckProfile(record.profile);
  if (!shape.ok)
    throw new SpecRefusal(
      "INVALID_INPUT",
      "the profile does not match the schema",
      describeIssues(shape.issues),
    );
  const profileDigest = checkProfileDigest(record.profile as CheckProfile);
  const profileId = randomUUID();
  await pool.query(
    `INSERT INTO collab_check_profiles (id, pilot_project_id, profile, profile_digest, submitted_by_user)
     VALUES ($1, $2, $3::jsonb, $4, $5)`,
    [profileId, pilotProjectId, JSON.stringify(record.profile), profileDigest, principal.userId],
  );
  return { profileId, profileDigest };
}

/** Approve a proposed check profile; same lead lock and authority as a specification approval. */
export async function approveCheckProfile(
  pool: Pool,
  principal: SpecPrincipal,
  input: unknown,
): Promise<{ profileId: string; profileDigest: string; replayed: boolean }> {
  const record = exactInput(input, ["pilotProjectId", "profileId", "expectedDigest"]);
  const pilotProjectId = uuidOf(record, "pilotProjectId");
  const profileId = uuidOf(record, "profileId");
  const expectedDigest = digestOf(record, "expectedDigest");
  refuseDevice(principal);

  return inApproval(pool, async (db) => {
    const leadUserId = await lockDesignatedLead(db, pilotProjectId);
    await authorizeLead(db, principal, leadUserId, pilotProjectId);
    const found = await db.query<{
      profile: unknown;
      profile_digest: string;
      state: string;
      approved_by_user: string | null;
    }>(
      `SELECT profile, profile_digest, state, approved_by_user
         FROM collab_check_profiles WHERE id = $1 AND pilot_project_id = $2 FOR UPDATE`,
      [profileId, pilotProjectId],
    );
    const row = found.rows[0];
    if (row === undefined)
      throw new SpecRefusal("NOT_FOUND", "no such check profile in this project");
    if (
      !validateCheckProfile(row.profile).ok ||
      checkProfileDigest(row.profile as CheckProfile) !== row.profile_digest
    ) {
      throw new SpecRefusal(
        "INTEGRITY_FAILURE",
        "the stored profile does not match its recorded digest",
      );
    }
    if (row.state === "approved") {
      if (expectedDigest === row.profile_digest && row.approved_by_user === principal.userId) {
        return { profileId, profileDigest: row.profile_digest, replayed: true };
      }
      throw new SpecRefusal("PROPOSAL_NOT_PENDING", "this profile is already approved");
    }
    if (expectedDigest !== row.profile_digest) {
      throw new SpecRefusal("DIGEST_MISMATCH", "the profile is not the one that was reviewed");
    }
    await db.query(
      `UPDATE collab_check_profiles SET state = 'approved', approved_by_user = $2, approved_at = now()
        WHERE id = $1`,
      [profileId, principal.userId],
    );
    return { profileId, profileDigest: row.profile_digest, replayed: false };
  });
}

/**
 * The approver approves the check the server is configured with for this project: one transaction
 * under the lead lock, so a double click or a repeat makes one row. `profile` comes from the
 * operator's checks file, never from the caller.
 */
export async function approveConfiguredCheck(
  pool: Pool,
  principal: SpecPrincipal,
  input: { readonly pilotProjectId: string; readonly profile: CheckProfile },
): Promise<{ profileDigest: string; replayed: boolean }> {
  refuseDevice(principal);
  const { pilotProjectId, profile } = input;
  const profileDigest = checkProfileDigest(profile);
  return inApproval(pool, async (db) => {
    const leadUserId = await lockDesignatedLead(db, pilotProjectId);
    await authorizeLead(db, principal, leadUserId, pilotProjectId);
    const prior = await db.query(
      `SELECT 1 FROM collab_check_profiles
        WHERE pilot_project_id = $1 AND profile_digest = $2 AND state = 'approved'`,
      [pilotProjectId, profileDigest],
    );
    if ((prior.rowCount ?? 0) > 0) return { profileDigest, replayed: true };
    await db.query(
      `INSERT INTO collab_check_profiles
         (id, pilot_project_id, profile, profile_digest, submitted_by_user, state,
          approved_by_user, approved_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, 'approved', $5, now())`,
      [randomUUID(), pilotProjectId, JSON.stringify(profile), profileDigest, principal.userId],
    );
    return { profileDigest, replayed: false };
  });
}
