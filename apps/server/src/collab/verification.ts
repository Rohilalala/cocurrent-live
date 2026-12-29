import type { Pool, PoolClient } from "pg";
import {
  canonicalHash,
  candidateDigest,
  checkProfileDigest,
  matchFailureClearances,
  validateCheckProfile,
  type BoundaryProblem,
  type Candidate,
  type CaptureBlockedReason,
  type CheckProfile,
  type DataFinish,
  type DataStatus,
  type Finding,
  type RoomCandidate,
  type RoomVerification,
  type RunnerJob,
  type SignedSnapshotManifest,
  type SnapshotFile,
} from "@cocurrent/contracts";
import {
  contributionView,
  coversPath,
  demoExecutionEvidence,
  projectDemoStatus,
  scopeDifference,
} from "@cocurrent/analysis";
import type { PersistedAttempt } from "../attempts.js";
import {
  createDemoRuntime,
  type DemoResult,
  type DemoRunnerResult,
  type DemoRuntime,
  type ProjectDemoStatus,
  type SelectedSnapshot,
  type SelectionSource,
  type SourceSelection,
} from "../demo-runtime.js";
import { readCurrentDispatch } from "../dispatch.js";
import { acquireProjectOwnership, type ProjectOwnership } from "../ownership.js";
import type { DeviceActor } from "../pilot/auth.js";
import { ServiceScheduler, type ServiceState } from "../service.js";
import { UNREACHABLE, type RoomChecks } from "./checks.js";
import { appendEvent } from "./events.js";
import { sayLeftOut, type LeftOut } from "./left-out.js";
import { runLedgered } from "./ledger.js";
import {
  CollabRefusal,
  bindingOf,
  freshRoom,
  wireId,
  type OperationInput,
  type OperationOutcome,
  type ParticipantRow,
  type RoomRow,
} from "./participants.js";
import { toSeq, whenRoomsFree, withRoomLock } from "./rooms.js";
import { SpecRefusal, readApprovedSpec } from "./spec.js";
import { Turns, type Turn } from "./turns.js";

/**
 * Room verification (docs/mcp-collaboration/PLAN.md §7.7, §7.10; ACCEPTANCE A09-A13, A56, A60).
 *
 * The existing verification core does the work: `DemoRuntime` (candidate identity, durable
 * dispatch, result storage), `ServiceScheduler` with a per-room ownership lock, the real
 * constrained runner, the analysis projection and the shared clearance matcher. This module only
 * supplies what a ROOM decides: which contributions are required, available and excluded on every
 * dispatch, the pins the job carries (from the room row and its approved profile, never from a
 * caller), and the status view read back through the `status` operation.
 */

type Queryable = { query: Pool["query"] };

/**
 * Companion presence windows (PLAN §7.7). The age is of the last sign of life: the newest
 * heartbeat, or the join until the first one arrives (D10). Release, room view, status and metrics
 * measure it that way; `lastHeartbeatAt` stays null until a heartbeat has really arrived. Selection
 * is the exception: without a heartbeat no work counts (`selectRoom`).
 */
export const PRESENCE_WINDOWS = Object.freeze({ staleAfterMs: 45_000, absentAfterMs: 90_000 });

export type Presence = "observed" | "stale" | "absent";

export function presenceOf(ageMs: number | null): Presence {
  if (ageMs === null || ageMs > PRESENCE_WINDOWS.absentAfterMs) return "absent";
  return ageMs > PRESENCE_WINDOWS.staleAfterMs ? "stale" : "observed";
}

export type ExclusionReason = RoomCandidate["excluded"][number]["reason"];

export interface RoomPins {
  readonly epochId: string;
  readonly baseCommit: string;
  readonly specRevision: number;
  readonly checkProfileDigest: string;
  readonly runnerImageDigest: string;
}

interface ParticipantFacts {
  readonly participantId: string;
  readonly sessionId: string;
  /** The membership: the same person in this project across participations (rejoins). */
  readonly memberId: string;
  /** Sequence of its participant.joined event: join order without the database clock; null when
   * the event is missing, and such a participation never supersedes nor is superseded. */
  readonly joinedSeq: number | null;
  readonly state: string;
  readonly heartbeatAgeMs: number | null;
  readonly lastHeartbeatAt: Date | null;
  /** The reason the companion last reported its capture refused (heartbeat), or null. */
  readonly captureBlocked: CaptureBlockedReason | null;
  /** The captureDigest the companion last reported as its state (or undetermined); null from an
   * older companion, which the delivered check then leaves to the other rules. */
  readonly captureHead: string | null;
  readonly intentRevision: number | null;
  /** The approved revision the effective intent was resolved against. */
  readonly intentSpecRevision: number | null;
  readonly retained: {
    readonly sequence: number;
    readonly manifestHash: string;
    /** Null for a snapshot retained by leave (no candidate needed). */
    readonly attemptId: string | null;
    readonly epochId: string;
    readonly baseCommit: string;
    /** captureDigest of the snapshot; null for a row admitted before migration 0020. */
    readonly digest: string | null;
    /** It went without a saved file (Snapshot `unsupported`). */
    readonly partial: boolean;
  } | null;
  /** Every scope this contributor handed away, as recorded (history; never rewritten). */
  readonly transfers: readonly TransferFact[];
  readonly withdrawn: readonly string[];
  readonly latest: {
    readonly sequence: number;
    readonly manifestHash: string;
    readonly epochId: string;
    readonly baseCommit: string;
    readonly specRevision: number;
    readonly intentRevision: number;
    readonly digest: string | null;
  } | null;
}

export interface TransferFact {
  readonly handoffId: string;
  readonly to: string;
  readonly scopePaths: readonly string[];
  readonly checkpointSequence: number;
  /** The room revision the accept produced; absent on records written before review 19. */
  readonly roomRevision?: number;
}

export interface Contribution {
  readonly sessionId: string;
  readonly sequence: number;
  /** What is assembled: the snapshot's manifest hash, or its contribution view's (M7). */
  readonly manifestHash: string;
  readonly retained: boolean;
  /** Present only for a view: the snapshot's own hash and the entry paths taken out of it. */
  readonly rawManifestHash?: string;
  readonly removedPaths?: readonly string[];
}

export interface RoomSelection {
  /** Null when the room cannot be verified at all; `setup` says why. */
  readonly pins: RoomPins | null;
  readonly setup: readonly BoundaryProblem[];
  readonly required: readonly string[];
  readonly included: readonly Contribution[];
  readonly excluded: readonly { readonly sessionId: string; readonly reason: ExclusionReason }[];
  /** Covers pins, required, included tuples and exclusions. Not whether a snapshot is retained. */
  readonly digest: string;
  readonly facts: readonly ParticipantFacts[];
  /** Every accepted transfer the views were built from. */
  readonly transfers: readonly (TransferFact & { readonly from: string })[];
}

const setupProblem = (detail: string): BoundaryProblem => ({ code: "SETUP_REQUIRED", detail });

/** The room's approved, pinned profile, re-hashed from stored content. */
async function pinnedProfile(
  db: Queryable,
  room: RoomRow,
): Promise<{ profile: CheckProfile; digest: string } | BoundaryProblem> {
  if (room.profile_id === null) return setupProblem("the room pins no check profile (HD-B)");
  const res = await db.query<{ profile: CheckProfile; profile_digest: string; state: string }>(
    `SELECT profile, profile_digest, state FROM collab_check_profiles
      WHERE id = $1 AND pilot_project_id = $2`,
    [room.profile_id, room.pilot_project_id],
  );
  const row = res.rows[0];
  if (row === undefined || row.state !== "approved") {
    return setupProblem("the pinned check profile is not an approved profile of this project");
  }
  if (
    !validateCheckProfile(row.profile).ok ||
    checkProfileDigest(row.profile) !== row.profile_digest
  ) {
    return setupProblem("the pinned check profile no longer hashes to its approved digest");
  }
  return { profile: row.profile, digest: row.profile_digest };
}

async function participantFacts(db: Queryable, room: RoomRow): Promise<ParticipantFacts[]> {
  const res = await db.query<{
    id: string;
    member_id: string;
    joined_seq: string | null;
    state: string;
    last_heartbeat_at: Date | null;
    age_ms: string | null;
    capture_blocked: CaptureBlockedReason | null;
    capture_head: string | null;
    intent_revision: number | null;
    intent_spec_revision: number | null;
    final_sequence: string | null;
    final_manifest_hash: string | null;
    final_attempt_id: string | null;
    transfers: TransferFact[] | null;
    withdrawals: { paths: string[] }[] | null;
    f_epoch: string | null;
    f_base: string | null;
    f_digest: string | null;
    sequence: string | null;
    manifest_hash: string | null;
    epoch_id: string | null;
    base_commit: string | null;
    spec_revision: number | null;
    s_intent: number | null;
    s_digest: string | null;
    f_partial: boolean | null;
  }>(
    `SELECT p.id, p.member_id, p.state, p.last_heartbeat_at, p.capture_blocked, p.capture_head,
            (SELECT e.seq FROM collab_events e
              WHERE e.room_id = p.room_id AND e.type = 'participant.joined'
                AND e.subject_ref = 'participant:pt.' || p.id::text)::text AS joined_seq,
            (EXTRACT(EPOCH FROM (now() - COALESCE(p.last_heartbeat_at, p.joined_at))) * 1000)::bigint::text AS age_ms,
            i.revision AS intent_revision, i.spec_revision AS intent_spec_revision,
            c.final_sequence::text, c.final_manifest_hash, c.final_attempt_id,
            c.transfers, c.withdrawals,
            f.epoch_id AS f_epoch, f.base_commit AS f_base, f.capture_digest AS f_digest,
            f.manifest ? 'unsupported' AS f_partial,
            s.sequence::text, s.manifest_hash, s.epoch_id, s.base_commit, s.spec_revision,
            s.intent_revision AS s_intent, s.capture_digest AS s_digest
       FROM collab_participants p
       LEFT JOIN collab_intents i ON i.participant_id = p.id
       LEFT JOIN collab_contributions c ON c.participant_id = p.id
       LEFT JOIN session_snapshots f
              ON f.project_id = c.project_id AND f.session_id = c.session_id
             AND f.sequence = c.final_sequence
       LEFT JOIN LATERAL (
            SELECT sequence, manifest_hash, epoch_id, base_commit, spec_revision, intent_revision,
                   capture_digest
              FROM session_snapshots
             WHERE project_id = $2 AND session_id = 'pt.' || p.id::text
             ORDER BY sequence DESC LIMIT 1) s ON true
      WHERE p.room_id = $1
      ORDER BY p.id`,
    [room.id, room.project_id],
  );
  const facts = res.rows.map((r) => ({
    participantId: r.id,
    sessionId: wireId.participant(r.id),
    memberId: r.member_id,
    joinedSeq: r.joined_seq === null ? null : toSeq(r.joined_seq),
    state: r.state,
    heartbeatAgeMs: r.age_ms === null ? null : Number(r.age_ms),
    lastHeartbeatAt: r.last_heartbeat_at,
    captureBlocked: r.capture_blocked,
    captureHead: r.capture_head,
    intentRevision: r.intent_revision,
    intentSpecRevision: r.intent_spec_revision,
    retained:
      r.final_sequence === null
        ? null
        : {
            sequence: toSeq(r.final_sequence),
            manifestHash: String(r.final_manifest_hash),
            attemptId: r.final_attempt_id,
            epochId: String(r.f_epoch),
            baseCommit: String(r.f_base),
            digest: r.f_digest,
            partial: r.f_partial === true,
          },
    transfers: r.transfers ?? [],
    withdrawn: (r.withdrawals ?? []).flatMap((w) => w.paths),
    latest:
      r.sequence === null
        ? null
        : {
            sequence: toSeq(r.sequence),
            manifestHash: String(r.manifest_hash),
            epochId: String(r.epoch_id),
            baseCommit: String(r.base_commit),
            specRevision: Number(r.spec_revision),
            intentRevision: Number(r.s_intent),
            digest: r.s_digest,
          },
  }));
  return facts;
}

/** A transfer's place in its room: the room revision its accept produced; unrecorded is oldest. */
const transferOrder = (t: TransferFact) => t.roomRevision ?? 0;

/**
 * Which files each contributor's transfers still take out of its view (PLAN §7.8, reviews 19 and
 * 20). Transfer records are immutable history. Effectiveness is decided per FILE PATH with the
 * shared path matching, never by comparing pattern strings: a path leaves P's view exactly while
 * the latest record that moved it away from P is later than the latest record that moved it back,
 * ordered by the room revision each accept produced (a record without one is the oldest).
 *
 * So a broader scope coming back (`src/**` after `src/producer.ts` went out) restores every file
 * it covers; a partial return restores only its own files and leaves the rest of the subtree out;
 * a file that only ever went out stays out; and A→B→C keeps it out of both earlier owners.
 */
function transferLedger(facts: readonly ParticipantFacts[]) {
  const records = facts.flatMap((p) => p.transfers.map((t) => ({ from: p.sessionId, t })));
  const handedBack = (who: string, path: string) => {
    let order = -1;
    for (const r of records) {
      if (r.t.to !== who || !coversPath(r.t.scopePaths, path)) continue;
      order = Math.max(order, transferOrder(r.t));
    }
    return order;
  };
  /** The record that last moved `path` away from `who`, when nothing moved it back since. */
  const handedAwayBy = (who: string, path: string): TransferFact | null => {
    let latest: TransferFact | null = null;
    let order = -1;
    for (const r of records) {
      if (r.from !== who || !coversPath(r.t.scopePaths, path)) continue;
      if (transferOrder(r.t) >= order) {
        order = transferOrder(r.t);
        latest = r.t;
      }
    }
    return latest !== null && order > handedBack(who, path) ? latest : null;
  };
  return {
    handedAwayBy,
    excluded: (who: string, path: string) => handedAwayBy(who, path) !== null,
  };
}

type TransferLedger = ReturnType<typeof transferLedger>;

/** Every participant is required except one that left with no admitted snapshot. */
const isRequired = (p: ParticipantFacts) => p.retained !== null || p.state !== "left";

/**
 * The delivered check (owner decision 2026-11-28), a backstop under every block rule that does not
 * depend on ordering: a participant whose companion reports a head that is not the digest of the
 * snapshot selection would use (retained, else latest) has not delivered its state. That covers no
 * snapshot, a row admitted before the digest was stored, and `undetermined`, which is never a
 * digest. No head (an older companion) leaves it to the other rules.
 */
const undelivered = ({ captureHead, retained, latest }: ParticipantFacts) =>
  captureHead !== null && captureHead !== (retained ?? latest)?.digest;

/** Excluded as capture_blocked: a block it holds, or a head the server does not hold. */
const blocked = (p: ParticipantFacts) => p.captureBlocked !== null || undelivered(p);

/**
 * Required, available and excluded contributions, computed now (PLAN §7.10).
 *
 * Required: every participant, in any activity state (M4 has no incorporation, transfer or
 * withdrawal). A finished participant contributes its retained final snapshot whatever its
 * presence; an active one its latest admitted snapshot, when its companion is not absent and the
 * snapshot matches the room's epoch, baseline, spec revision and its own effective intent revision.
 * Everything else is excluded with its reason. Presence and an ended native session never remove
 * a required contribution. Ordered by participant id.
 */
export async function selectRoom(db: Queryable, room: RoomRow): Promise<RoomSelection> {
  const setup: BoundaryProblem[] = [];
  let pins: RoomPins | null = null;
  if (room.epoch_id === null || room.base_commit === null) {
    setup.push(setupProblem("the room pins no epoch, baseline or check profile (HD-B)"));
  } else if (room.spec_revision === null) {
    setup.push(setupProblem("the room pins no approved specification revision"));
  } else {
    const profile = await pinnedProfile(db, room);
    if ("code" in profile) setup.push(profile);
    else {
      pins = {
        epochId: room.epoch_id,
        baseCommit: room.base_commit,
        specRevision: room.spec_revision,
        checkProfileDigest: profile.digest,
        runnerImageDigest: profile.profile.runnerImageDigest,
      };
    }
  }
  const facts = await participantFacts(db, room);
  const ledger = transferLedger(facts);
  // Owner decision 2026-11-26: a contribution retained while capture-blocked is superseded once the
  // SAME member has a later participation that is itself required. It then stops counting (history
  // stays recorded); completeness rests on that later participation's own fresh capture, through
  // the ordinary checks below. Nothing else, and no other member, clears it.
  // A participation with no join event has no order: it fails closed (never supersedes, never is).
  // The same for one that left or was released while a file of theirs could not be sent: nothing
  // can send it from that participation any more. A finished one passed its check as it is.
  const superseded = (p: ParticipantFacts) =>
    p.retained !== null &&
    (blocked(p) || (p.state === "left" && p.retained.partial)) &&
    p.joinedSeq !== null &&
    facts.some(
      (q) =>
        q.memberId === p.memberId &&
        q.joinedSeq !== null &&
        q.joinedSeq > (p.joinedSeq as number) &&
        isRequired(q),
    );
  const included: Contribution[] = [];
  const excluded: { sessionId: string; reason: ExclusionReason }[] = [];
  const exclude = (sessionId: string, reason: ExclusionReason) =>
    void excluded.push({ sessionId, reason });
  for (const p of facts) {
    if (superseded(p)) continue;
    if (p.retained !== null) {
      // Left or released while blocked: the retained snapshot is one the laptop had moved past, and
      // no heartbeat can clear it any more, so it stays excluded (and required).
      if (blocked(p)) exclude(p.sessionId, "capture_blocked");
      else if (p.retained.epochId === room.epoch_id && p.retained.baseCommit === room.base_commit) {
        included.push(
          await viewOf(
            db,
            room,
            p,
            {
              sessionId: p.sessionId,
              sequence: p.retained.sequence,
              manifestHash: p.retained.manifestHash,
              retained: true,
            },
            ledger,
          ),
        );
      } else exclude(p.sessionId, "retained_epoch_mismatch");
      continue;
    }
    // A participant that left with no admitted snapshot has no contribution to require.
    if (p.state === "left") continue;
    const s = p.latest;
    if (p.state === "paused") exclude(p.sessionId, "paused");
    else if (p.state !== "active" || s === null) exclude(p.sessionId, "no_snapshot");
    // The join grace (D10) is for release and display: it never lets work count.
    else if (p.lastHeartbeatAt === null || presenceOf(p.heartbeatAgeMs) === "absent") {
      exclude(p.sessionId, "companion_absent");
    } else if (s.epochId !== room.epoch_id || s.baseCommit !== room.base_commit) {
      exclude(p.sessionId, "epoch_mismatch");
    } else if (s.specRevision !== room.spec_revision) exclude(p.sessionId, "stale_spec_revision");
    // Independently of what any stored manifest claims: an intent resolved against an older
    // revision is stale context until the participant re-resolves it.
    else if (p.intentSpecRevision !== room.spec_revision) exclude(p.sessionId, "stale_context");
    else if (s.intentRevision !== p.intentRevision) exclude(p.sessionId, "stale_intent_revision");
    // The laptop moved on and its capture never reached us: the admitted snapshot is not its source.
    else if (blocked(p)) exclude(p.sessionId, "capture_blocked");
    else {
      included.push(
        await viewOf(
          db,
          room,
          p,
          {
            sessionId: p.sessionId,
            sequence: s.sequence,
            manifestHash: s.manifestHash,
            retained: false,
          },
          ledger,
        ),
      );
    }
  }
  const required = facts.filter((p) => isRequired(p) && !superseded(p)).map((p) => p.sessionId);
  const digest = canonicalHash({
    pins,
    required,
    included: included.map(({ sessionId, sequence, manifestHash }) => ({
      sessionId,
      sequence,
      manifestHash,
    })),
    excluded,
  } as never);
  const transfers = facts.flatMap((p) => p.transfers.map((t) => ({ ...t, from: p.sessionId })));
  return { pins, setup, required, included, excluded, digest, facts, transfers };
}

async function manifestAt(
  db: Queryable,
  room: RoomRow,
  sessionId: string,
  sequence: number,
): Promise<SignedSnapshotManifest | null> {
  const res = await db.query<{ manifest: SignedSnapshotManifest }>(
    "SELECT manifest FROM session_snapshots WHERE project_id = $1 AND session_id = $2 AND sequence = $3",
    [room.project_id, sessionId, String(sequence)],
  );
  return res.rows[0]?.manifest ?? null;
}

/**
 * A contribution through its VIEW (PLAN §7.8, §7.10): its snapshot with every handed-away scope
 * and withdrawn path removed, re-hashed so the runner re-verifies it like any manifest. The view
 * hash is what the candidate assembles; the raw hash and the removed scopes are recorded with it.
 * With nothing removed from its content the contribution is its snapshot, unchanged.
 */
async function viewOf(
  db: Queryable,
  room: RoomRow,
  p: ParticipantFacts,
  raw: Contribution,
  ledger: TransferLedger,
): Promise<Contribution> {
  if (p.transfers.length === 0 && p.withdrawn.length === 0) return raw;
  const manifest = await manifestAt(db, room, raw.sessionId, raw.sequence);
  if (manifest === null) return raw;
  // The EXACT entries this view leaves out, in the manifest's canonical order: an entry path is
  // out while a transfer holds it away from this contributor, or its own withdrawal covers it
  // (review 20). Recording paths, not patterns, is what lets the runner rebuild this same view
  // later without consulting any transfer state.
  const removed = [...manifest.files, ...(manifest.unsupported ?? [])]
    .map((f) => f.path)
    .filter((path) => ledger.excluded(p.sessionId, path) || coversPath(p.withdrawn, path));
  if (removed.length === 0) return raw;
  const view = contributionView(manifest, removed);
  if (view.manifestHash === raw.manifestHash) return raw;
  return {
    ...raw,
    manifestHash: view.manifestHash,
    rawManifestHash: raw.manifestHash,
    removedPaths: removed,
  };
}

/**
 * Old-owner edits after a transfer (PLAN §7.8): the offerer's latest admitted snapshot differs from
 * its checkpoint inside a scope it handed away. Such an edit is outside its view, is not assembled,
 * and is reported attributed to it, for the humans to decide.
 */
async function staleOwnerFindings(
  db: Queryable,
  room: RoomRow,
  facts: readonly ParticipantFacts[],
  candidateId: string | null,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const ledger = transferLedger(facts);
  for (const p of facts) {
    if (p.transfers.length === 0 || p.latest === null) continue;
    const latest = await manifestAt(db, room, p.sessionId, p.latest.sequence);
    if (latest === null) continue;
    for (const t of p.transfers) {
      const checkpoint = await manifestAt(db, room, p.sessionId, t.checkpointSequence);
      if (checkpoint === null) continue;
      // The same per-path result as the view (review 20): only paths this record still holds
      // away from the contributor. A file it got back is its own work again.
      const paths = scopeDifference(
        checkpoint.files as SnapshotFile[],
        latest.files as SnapshotFile[],
        t.scopePaths,
      ).filter((path) => ledger.handedAwayBy(p.sessionId, path)?.handoffId === t.handoffId);
      if (paths.length === 0) continue;
      findings.push({
        id: `so.${t.handoffId.slice(3, 35)}.${String(p.latest.sequence)}`,
        code: "stale_owner_edit",
        category: "scope",
        severity: "warning",
        summary:
          `${p.sessionId} saved changes in scope it handed to ${t.to} (${t.handoffId}); they are outside its contribution view and are not assembled`.slice(
            0,
            480,
          ),
        affectedIds: [p.sessionId, t.to, t.handoffId],
        paths: paths.slice(0, 64),
        candidateId,
        revision: p.latest.sequence,
        evidenceRefs: [],
        state: "open",
      });
    }
  }
  return findings;
}

/** Declared scopes of the job's participants, for the analysis projection. */
async function scopesFor(db: Queryable, job: RunnerJob): Promise<unknown[]> {
  const res = await db.query<{
    participant_id: string;
    revision: number;
    spec_revision: number;
    task_ids: string[];
    requirement_ids: string[];
    contract_ids: string[];
    planned_paths: string[];
  }>(
    `SELECT participant_id, revision, spec_revision, task_ids, requirement_ids, contract_ids,
            planned_paths
       FROM collab_intents WHERE 'pt.' || participant_id::text = ANY($1)`,
    [job.participants.map((p) => p.sessionId)],
  );
  return res.rows.map((r) => ({
    sessionId: wireId.participant(r.participant_id),
    taskIds: r.task_ids,
    requirementIds: r.requirement_ids,
    contractIds: r.contract_ids,
    plannedPaths: r.planned_paths,
    expectedSpecRevision: r.spec_revision,
    expectedIntentRevision: r.revision,
  }));
}

const awaiting = (excluded: RoomSelection["excluded"]): BoundaryProblem => ({
  code: "AWAITING_PARTICIPANTS",
  detail: `no required contribution is available: ${excluded.map((x) => `${x.sessionId} ${x.reason}`).join(", ")}`,
});

/** The DemoRuntime selection source for one room. */
export class RoomSelectionSource implements SelectionSource {
  constructor(
    private readonly pool: Pool,
    private readonly room: RoomRow,
  ) {}

  async select(db: Queryable): Promise<DemoResult<{ readonly selection: SourceSelection }>> {
    const room = await freshRoom(db, this.room.id);
    const chosen = await selectRoom(db, room);
    if (chosen.pins === null) return { ok: false, problems: chosen.setup };
    if (chosen.included.length === 0) {
      return {
        ok: false,
        problems: [awaiting(chosen.excluded)],
      };
    }
    const rows = await db.query<{
      session_id: string;
      sequence: string;
      manifest_hash: string;
      manifest: Record<string, unknown>;
      blobs_dir: string;
    }>(
      `SELECT session_id, sequence::text, manifest_hash, manifest, blobs_dir
         FROM session_snapshots
        WHERE project_id = $1
          AND (session_id, sequence) IN (SELECT * FROM unnest($2::text[], $3::bigint[]))
        ORDER BY session_id`,
      [
        room.project_id,
        chosen.included.map((c) => c.sessionId),
        chosen.included.map((c) => String(c.sequence)),
      ],
    );
    const views = new Map(chosen.included.map((c) => [c.sessionId, c] as const));
    const selected: SelectedSnapshot[] = rows.rows.map((r) => {
      const chosenView = views.get(r.session_id);
      const manifest =
        chosenView?.removedPaths === undefined
          ? r.manifest
          : (contributionView(
              r.manifest as unknown as SignedSnapshotManifest,
              chosenView.removedPaths,
            ) as unknown as Record<string, unknown>);
      return {
        sessionId: r.session_id,
        sequence: toSeq(r.sequence),
        manifestHash: chosenView?.manifestHash ?? r.manifest_hash,
        manifest,
        blobsDir: r.blobs_dir,
      };
    });
    return {
      ok: true,
      selection: { rows: selected, pins: chosen.pins, identity: chosen.digest },
    };
  }

  whenFree<T>(work: () => Promise<T>): Promise<T> {
    return whenRoomsFree([this.room.id], null, work);
  }

  async bind(
    client: PoolClient,
    attempt: PersistedAttempt,
    selection: SourceSelection,
  ): Promise<readonly BoundaryProblem[]> {
    // Lock order here: the attempt cursor (allocateWithin), then this room's row. Nothing takes
    // the room row and then the cursor, so the two orders cannot deadlock.
    await client.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [this.room.id]);
    const room = await freshRoom(client, this.room.id);
    const again = await selectRoom(client, room);
    if (again.digest !== selection.identity) {
      return [
        {
          code: "SELECTION_CHANGED",
          detail:
            "the room's contributions moved while this candidate was prepared; it is re-selected",
        },
      ];
    }
    await client.query(
      `INSERT INTO collab_candidate_selections
         (attempt_id, room_id, selection_digest, required, included, excluded, transfers)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb)`,
      [
        attempt.attemptId,
        room.id,
        again.digest,
        JSON.stringify(again.required),
        JSON.stringify(again.included),
        JSON.stringify(again.excluded),
        JSON.stringify(again.transfers),
      ],
    );
    for (const c of again.included) {
      if (c.removedPaths === undefined || c.rawManifestHash === undefined) continue;
      await client.query(
        `INSERT INTO collab_contribution_views
           (view_hash, project_id, session_id, sequence, raw_manifest_hash, removed_scopes)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (view_hash) DO NOTHING`,
        [
          c.manifestHash,
          room.project_id,
          c.sessionId,
          String(c.sequence),
          c.rawManifestHash,
          c.removedPaths,
        ],
      );
    }
    // The current candidate is part of every participant's stable delivery context (M5), so
    // preparing one advances the room revision in the same transaction.
    const bumped = await client.query<{ revision: string }>(
      "UPDATE collab_rooms SET revision = revision + 1 WHERE id = $1 RETURNING revision",
      [room.id],
    );
    await appendEvent(client, room.id, {
      type: "candidate.updated",
      audience: { kind: "all" },
      subjectRef: `candidate:${attempt.attemptId}`,
      revision: toSeq(bumped.rows[0]?.revision),
      summary: "A verification candidate was prepared for this room",
      payload: {
        attemptId: attempt.attemptId,
        ordinal: attempt.ordinal,
        candidateDigest: attempt.candidateDigest,
      },
    });
    return [];
  }

  /**
   * Inside the result's own transaction: lock the room row, advance its revision and note the
   * recorded outcome, so a delivered candidate status never changes without a vector advance.
   */
  async recording(
    client: PoolClient,
    result: {
      readonly attemptId: string;
      readonly status: string;
      readonly checks?: readonly { readonly checkId: string; readonly result: string }[];
      readonly leftOut?: unknown;
    },
  ): Promise<void> {
    await client.query("SELECT id FROM collab_rooms WHERE id = $1 FOR UPDATE", [this.room.id]);
    // A check runs to its end, so its result can be about work that has moved on; say so.
    const taken = await client.query<{ selection_digest: string; excluded: unknown[] }>(
      "SELECT selection_digest, excluded FROM collab_candidate_selections WHERE attempt_id = $1",
      [result.attemptId],
    );
    const now = await selectRoom(client, await freshRoom(client, this.room.id));
    const of = taken.rows[0]?.selection_digest === now.digest ? "this room" : "earlier work";
    await this.sayUnchecked(client, result);
    // The same word `status` says: a pass that left someone out is `incomplete`.
    const status = candidateStatus(result.status, taken.rows[0]?.excluded ?? []);
    // Sessions hear of a broken check once: again only when what fails is different, and once more
    // when it passes on this room's work after they were told.
    const excluded = (taken.rows[0]?.excluded ?? []) as { sessionId: string; reason: string }[];
    const failing =
      status === "passed"
        ? status
        : [
            status,
            ...(result.checks ?? []).filter((c) => c.result !== "passed").map((c) => c.checkId),
            ...excluded.map((e) => `${e.sessionId}:${e.reason}`),
          ]
            .toSorted()
            .join(" ");
    const told = await client.query<{ failing: string }>(
      `SELECT payload->>'failing' AS failing FROM collab_events
        WHERE room_id = $1 AND type = 'candidate.updated' AND payload->>'news' = 'true'
        ORDER BY seq DESC LIMIT 1`,
      [this.room.id],
    );
    const last = told.rows[0]?.failing;
    const news =
      status === "passed"
        ? last !== undefined && last !== status && of === "this room"
        : failing !== last;
    const bumped = await client.query<{ revision: string }>(
      "UPDATE collab_rooms SET revision = revision + 1 WHERE id = $1 RETURNING revision",
      [this.room.id],
    );
    await appendEvent(client, this.room.id, {
      type: "candidate.updated",
      audience: { kind: "all" },
      subjectRef: `candidate:${result.attemptId}`,
      revision: toSeq(bumped.rows[0]?.revision),
      summary: (news && status === "passed"
        ? "The check that failed passes again for this room"
        : `A verification result was recorded for ${of}: ${status}` +
          (status === "passed" ? "" : "; status tells why")
      ).slice(0, 240),
      payload: { attemptId: result.attemptId, status, failing, news },
    });
  }

  /**
   * A picture or other binary file is only worth a word once a check went without it: tell whoever
   * saved it, once per file.
   */
  private async sayUnchecked(client: PoolClient, result: object): Promise<void> {
    const left = (result as { leftOut?: Unchecked }).leftOut?.paths ?? [];
    const perSession = new Map<string, LeftOut[]>();
    for (const { path, sessions, why } of left) {
      if (why !== "binary") continue;
      for (const session of sessions) {
        perSession.set(session, [...(perSession.get(session) ?? []), { path, reason: why }]);
      }
    }
    for (const [session, files] of perSession) {
      const participant = session.slice(3);
      const told = await client.query<{ path: string }>(
        `SELECT DISTINCT jsonb_array_elements_text(payload->'leftOut') AS path FROM collab_events
          WHERE room_id = $1 AND audience_participant_ids = ARRAY[$2]::uuid[]
            AND payload ? 'leftOut'`,
        [this.room.id, participant],
      );
      const known = new Set(told.rows.map((r) => r.path));
      const room = await freshRoom(client, this.room.id);
      await sayLeftOut(
        client,
        this.room.id,
        participant,
        toSeq(room.revision),
        files.filter((f) => !known.has(f.path)),
        true,
      );
    }
  }

  /**
   * The runner input for a job participant that is a contribution VIEW: recomputed from the stored
   * snapshot and the recorded removed scopes, returned only when it hashes to the dispatched hash.
   */
  async viewOf(
    participant: {
      readonly sessionId: string;
      readonly sequence: number;
      readonly manifestHash: string;
    },
    raw: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    const res = await this.pool.query<{ removed_scopes: string[] }>(
      `SELECT removed_scopes FROM collab_contribution_views
        WHERE view_hash = $1 AND project_id = $2 AND session_id = $3 AND sequence = $4`,
      [
        participant.manifestHash,
        this.room.project_id,
        participant.sessionId,
        String(participant.sequence),
      ],
    );
    const removed = res.rows[0]?.removed_scopes;
    if (removed === undefined) return null;
    const view = contributionView(raw as unknown as SignedSnapshotManifest, removed);
    return view.manifestHash === participant.manifestHash
      ? (view as unknown as Record<string, unknown>)
      : null;
  }

  async identityOf(attemptId: string): Promise<string | null> {
    const res = await this.pool.query<{ selection_digest: string }>(
      "SELECT selection_digest FROM collab_candidate_selections WHERE attempt_id = $1",
      [attemptId],
    );
    return res.rows[0]?.selection_digest ?? null;
  }

  async approvedFor(
    job: RunnerJob,
    attemptId: string,
  ): Promise<
    DemoResult<{
      readonly graph: unknown;
      readonly profile: unknown;
      readonly scopes: unknown;
      readonly excludedSessions: readonly string[];
    }>
  > {
    const profile = await this.pool.query<{ profile: CheckProfile; profile_digest: string }>(
      `SELECT profile, profile_digest FROM collab_check_profiles
        WHERE pilot_project_id = $1 AND state = 'approved' AND profile_digest = $2
        ORDER BY created_at LIMIT 1`,
      [this.room.pilot_project_id, job.checkProfileDigest],
    );
    const row = profile.rows[0];
    if (row === undefined || checkProfileDigest(row.profile) !== job.checkProfileDigest) {
      return {
        ok: false,
        problems: [setupProblem("no approved profile of this project hashes to the job's digest")],
      };
    }
    let graph: unknown;
    try {
      // The analysis projection reads an approved graph AT its server-assigned revision.
      const approved = await readApprovedSpec(
        this.pool,
        this.room.pilot_project_id,
        job.specRevision,
      );
      graph = {
        projectId: approved.graph.projectId,
        specRevision: approved.revision,
        nodes: approved.graph.nodes,
        edges: approved.graph.edges,
      };
    } catch (cause) {
      if (cause instanceof SpecRefusal) {
        return { ok: false, problems: [setupProblem("the job's approved revision is unreadable")] };
      }
      throw cause;
    }
    const selection = await this.pool.query<{ excluded: { sessionId: string }[] }>(
      "SELECT excluded FROM collab_candidate_selections WHERE attempt_id = $1",
      [attemptId],
    );
    const recorded = selection.rows[0];
    if (recorded === undefined) {
      return {
        ok: false,
        problems: [{ code: "SELECTION_MISSING", detail: `no selection for ${attemptId}` }],
      };
    }
    return {
      ok: true,
      graph,
      profile: row.profile,
      scopes: await scopesFor(this.pool, job),
      excludedSessions: recorded.excluded.map((x) => x.sessionId),
    };
  }
}

/**
 * The candidate status the shared evidence contract assigns: a run whose checks all passed but
 * that excluded a required contribution is an `incomplete` candidate (evidence.ts refuses
 * `passed` with exclusions). The runner's own result is stored unchanged; this is only the status
 * its evidence carries.
 */
export function candidateStatus(runnerStatus: string, excluded: readonly unknown[]): string {
  return excluded.length > 0 && runnerStatus === "passed" ? "incomplete" : runnerStatus;
}

/** The analysis projection, fed exactly the dispatched snapshots and the recorded exclusions. */
const roomProjector: ProjectDemoStatus = (input) =>
  projectDemoStatus({
    job: input.job,
    attemptId: input.attemptId,
    ordinal: input.ordinal,
    sourcePosition: input.sourcePosition,
    currentIdentity: input.currentIdentity,
    approvedGraph: input.approvedGraph as never,
    profile: input.profile as never,
    scopes: (input.scopes ?? []) as never,
    snapshots: (input.snapshots ?? []).map((s) => s.manifest) as never,
    excludedSessions: input.excludedSessions ?? [],
    // The raw runner output stays in the stored result; this names the record, not log text.
    result: {
      ...input.result,
      status: candidateStatus(input.result.status, input.excludedSessions ?? []),
      logs: `runner://${input.result.candidateDigest}/${input.attemptId}`,
    },
  } as never) as unknown as Record<string, unknown>;

/* -------------------------------------------------------------------------- */
/* The per-room verification service                                            */
/* -------------------------------------------------------------------------- */

export interface CollabVerificationOptions {
  readonly pool: Pool;
  /** For the per-room ownership sessions (ownership.ts). */
  readonly databaseUrl: string;
  /** The operator's checks (checks.ts); absent means every room is setup_required. */
  readonly checks?: RoomChecks | undefined;
  readonly onEvent?: ((event: string, payload: Record<string, unknown>) => void) | undefined;
  /** How many checks run at once; 1. A server takes the checks service's number (`limit`). */
  readonly concurrentChecks?: number | undefined;
}

interface RoomEntry {
  readonly runtime: DemoRuntime;
  readonly scheduler: ServiceScheduler;
  readonly ownership: ProjectOwnership;
}

/**
 * One ServiceScheduler per configured room, each holding that room's ownership lock, and one line
 * for the host's runner places (turns.ts, PLAN §7.10). Admission and heartbeats request a cycle; a
 * cycle with something new to check waits its turn and then takes the newest work. A started check
 * runs to its end: newer work never cancels it, it is what the next check takes.
 */
export class CollabVerification {
  private readonly rooms = new Map<string, Promise<RoomEntry | null>>();
  /**
   * Each room's latest scheduler. One that lost ownership stays here, stopped for good, until a
   * fresh one replaces it, so the loss stays visible (`states`).
   */
  private readonly schedulers = new Map<string, ServiceScheduler>();
  private readonly turns: Turns;
  private closed = false;

  constructor(private readonly o: CollabVerificationOptions) {
    this.turns = new Turns(o.concurrentChecks ?? 1);
  }

  /** How many checks may run at once, as told after start-up. */
  limit(concurrentChecks: number): void {
    this.turns.limit(concurrentChecks);
  }

  /** Whether this room's check is running or waiting here, and since when. */
  turnOf(roomId: string): Turn | undefined {
    return this.turns.of(roomId);
  }

  /** Whether this room's check is failing to start: being retried, or given up for now. */
  troubleOf(roomId: string): Trouble | undefined {
    const state = this.schedulers.get(roomId)?.currentState().state;
    return state === "retrying" || state === "degraded" ? state : undefined;
  }

  /** For /metrics. */
  backlog(): { waiting: number; oldestSeconds: number } {
    return this.turns.backlog();
  }

  get checks(): RoomChecks | undefined {
    return this.o.checks;
  }

  /** Every room's scheduler state, for readiness and metrics (CC-016). */
  states(): ServiceState[] {
    return [...this.schedulers.values()].map((s) => s.currentState().state);
  }

  /** New source was admitted in the room. A check already running is left to finish. */
  admitted(roomId: string): void {
    this.poke(roomId, "snapshot");
  }

  /** Something that changes availability happened (heartbeat, finish). */
  poke(roomId: string, reason: string): void {
    void this.entry(roomId).then((e) => e?.scheduler.request(reason));
  }

  /** Resume every configured open room (pending dispatches included). */
  async start(): Promise<void> {
    const res = await this.o.pool.query<{ id: string }>(
      "SELECT id FROM collab_rooms WHERE state = 'open' AND epoch_id IS NOT NULL ORDER BY id",
    );
    for (const row of res.rows) this.poke(row.id, "startup");
  }

  /** The room's runtime, for tests and diagnostics; null when it cannot be verified here. */
  async runtimeFor(roomId: string): Promise<DemoRuntime | null> {
    return (await this.entry(roomId))?.runtime ?? null;
  }

  async settle(roomId: string): Promise<void> {
    await (await this.entry(roomId))?.scheduler.settle();
  }

  async close(): Promise<void> {
    this.closed = true;
    // First, so that a place freed by one room's stopped run is not given to the next.
    this.turns.close();
    for (const pending of this.rooms.values()) {
      const e = await pending;
      await e?.scheduler.shutdown({ abortInFlight: true });
    }
    // A room that lost ownership may still be unwinding a run: no container outlives close().
    for (const scheduler of this.schedulers.values()) await scheduler.settle();
  }

  private entry(roomId: string): Promise<RoomEntry | null> {
    let pending = this.rooms.get(roomId);
    if (pending === undefined) {
      pending = this.create(roomId).catch((cause: unknown) => {
        this.o.onEvent?.("room_unavailable", { roomId, error: (cause as Error).name });
        this.rooms.delete(roomId);
        return null;
      });
      this.rooms.set(roomId, pending);
    }
    return pending;
  }

  private async create(roomId: string): Promise<RoomEntry | null> {
    if (this.closed) return null;
    // A scheduler that lost ownership stopped for good; its last cycle unwinds before a fresh one
    // can start, so this process never runs two for one room.
    const lost = this.schedulers.get(roomId);
    await lost?.settle();
    const room = await freshRoom(this.o.pool, roomId);
    // A room that lost ownership and has closed since is forgotten, not owned again.
    if (lost !== undefined && room.state !== "open") {
      this.schedulers.delete(roomId);
      this.rooms.delete(roomId);
      return null;
    }
    if (room.epoch_id === null) {
      this.rooms.delete(roomId);
      return null;
    }
    // No ownership is taken once close() has begun.
    if (this.closed) return null;
    const acquired = await acquireProjectOwnership(this.o.databaseUrl, room.project_id);
    if (!acquired.ok) {
      this.o.onEvent?.("ownership_refused", { roomId: room.project_id });
      this.rooms.delete(roomId);
      return null;
    }
    const company = await this.o.pool.query<{ organization_id: string }>(
      "SELECT organization_id FROM pilot_project_records WHERE id = $1",
      [room.pilot_project_id],
    );
    const source = new RoomSelectionSource(this.o.pool, room);
    const holder: { scheduler?: ServiceScheduler } = {};
    const checks = this.o.checks;
    const runtime = createDemoRuntime({
      pool: this.o.pool,
      projectId: room.project_id,
      epochId: room.epoch_id,
      baseCommit: String(room.base_commit),
      specRevision: room.spec_revision ?? 0,
      bindings: [],
      // Pins, graph and profile come from the room per job (selection source); these are the
      // identity kind and policy version every room job carries.
      approved: {
        graph: null,
        approvedRef: null,
        profile: null,
        checkProfileDigest: "",
        runnerImageDigest: "",
        imageIdentityKind: "registry-manifest",
        policyVersion: "0.2.0",
      },
      selection: source,
      projectDemoStatus: roomProjector,
      runDemoCandidate:
        checks === undefined
          ? undefined
          : (input) =>
              this.run(
                checks,
                room.pilot_project_id,
                input,
                holder.scheduler?.currentJobSignal(),
                holder.scheduler?.signal,
              ) as never,
    });
    const scheduler = new ServiceScheduler({
      runtime,
      pool: this.o.pool,
      projectId: room.project_id,
      ownership: acquired.ownership,
      // Without a runner nothing is ever run, so nothing waits for a place.
      ...(checks === undefined
        ? {}
        : {
            turn: async (signal: AbortSignal) => {
              const nothing = await this.due(room, source);
              if (nothing !== null) return { idle: nothing };
              const release = await this.turns.take(
                company.rows[0]?.organization_id ?? room.pilot_project_id,
                room.id,
                signal,
              );
              return release === null ? { idle: [] } : { release };
            },
          }),
      ...(this.o.onEvent === undefined
        ? {}
        : { onEvent: (event, payload) => this.o.onEvent?.(event, { roomId, ...payload }) }),
    });
    holder.scheduler = scheduler;
    this.schedulers.set(roomId, scheduler);
    // Ownership lost (CC-016): drop the entry, so a backoff timer or the room's next touch,
    // whichever comes first, acquires the lock again with a fresh scheduler. The advisory lock
    // decides between processes.
    acquired.ownership.events.once("lost", () => {
      this.rooms.delete(roomId);
      this.reacquire(roomId, scheduler, 0);
    });
    return { runtime, scheduler, ownership: acquired.ownership };
  }

  /**
   * Why this room has nothing to check, or null when it has: newer or different work than its
   * current attempt took, or a prepared attempt with no result (a restart). A heartbeat or poke
   * that brings neither takes no place in the line, and no attempt is allocated for it.
   */
  private async due(
    room: RoomRow,
    source: RoomSelectionSource,
  ): Promise<readonly BoundaryProblem[] | null> {
    const fresh = await selectRoom(this.o.pool, await freshRoom(this.o.pool, room.id));
    if (fresh.pins === null) return fresh.setup;
    if (fresh.included.length === 0) return [awaiting(fresh.excluded)];
    const current = await readCurrentDispatch(this.o.pool, room.project_id);
    if (!current.ok) return current.problems;
    if (current.dispatch === null) return null;
    const { attemptId } = current.dispatch.attempt;
    if ((await source.identityOf(attemptId)) !== fresh.digest) return null;
    const stored = await this.o.pool.query("SELECT 1 FROM attempt_results WHERE attempt_id = $1", [
      attemptId,
    ]);
    return stored.rowCount === 0 ? null : [];
  }

  /**
   * Try to own a room that lost ownership again, without waiting for a touch: 1 s doubling to a
   * 60 s cap, with jitter. Stops once a fresh scheduler replaced `dead`, the room is forgotten
   * (closed) or this verifier closes. entry() shares one pending create with any touch.
   */
  private reacquire(roomId: string, dead: ServiceScheduler, attempt: number): void {
    const delay = Math.min(60_000, 1_000 * 2 ** attempt) * (0.5 + Math.random());
    setTimeout(() => {
      if (this.closed || this.schedulers.get(roomId) !== dead) return;
      void this.entry(roomId).then((e) => {
        // Owned again: resume whatever is pending, as at startup.
        e?.scheduler.request("reacquired");
        if (!this.closed && this.schedulers.get(roomId) === dead) {
          this.reacquire(roomId, dead, attempt + 1);
        }
      });
    }, delay).unref();
  }

  /**
   * Run one attempt on the real runner (its place is already held). `checks.run` answers
   * setup_required when the project's configured check is not the room's approved one or the
   * baseline commit is absent: never run somewhere else and never passed.
   */
  private async run(
    checks: RoomChecks,
    pilotProjectId: string,
    input: { job: RunnerJob; attemptId: string; snapshots: readonly unknown[]; profile: unknown },
    signal: AbortSignal | undefined,
    /** The scheduler's lifecycle: aborted by shutdown or ownership loss. */
    lifecycle: AbortSignal | undefined,
  ): Promise<DemoRunnerResult> {
    const result = (await checks.run(pilotProjectId, {
      ...input,
      ...(signal === undefined ? {} : { signal }),
    })) as DemoRunnerResult;
    // A run this process aborted because it is shutting down or lost ownership (CC-016) is not
    // the candidate's result: stored, it would make the attempt terminal and the next owner would
    // never run it (A37). Thrown instead, the scheduler ends quietly and the dispatch stays pending
    // for the restart or the room's next owner.
    if ((this.closed || lifecycle?.aborted === true) && result.status === "cancelled") {
      throw new Error(
        "the run was cancelled by shutdown or ownership loss; the dispatch stays pending",
      );
    }
    return result;
  }
}

/* -------------------------------------------------------------------------- */
/* Status view                                                                  */
/* -------------------------------------------------------------------------- */

export interface StoredAttempt {
  readonly attemptId: string;
  readonly ordinal: number;
  readonly createdAt: Date;
  readonly job: RunnerJob;
  readonly status: string | null;
  readonly recordedAt: Date | null;
  readonly result: Record<string, unknown> | null;
  readonly projection: Record<string, unknown> | null;
  readonly selectionDigest: string | null;
  readonly included: Contribution[];
  readonly excluded: { sessionId: string; reason: ExclusionReason }[];
}

/**
 * The room's checks, oldest first, without their output: no view shows it, and it is most of what
 * is stored. `newestFinished`: only the latest one that has a result, and of that only what it left
 * out, which is all `finish` asks about while it holds the room.
 */
async function storedAttempts(
  db: Queryable,
  room: RoomRow,
  newestFinished = false,
): Promise<StoredAttempt[]> {
  const res = await db.query<{
    attempt_id: string;
    ordinal: string;
    created_at: Date;
    candidate_digest: string;
    job: RunnerJob;
    status: string | null;
    recorded_at: Date | null;
    result: Record<string, unknown> | null;
    projection: Record<string, unknown> | null;
    selection_digest: string | null;
    included: Contribution[] | null;
    excluded: { sessionId: string; reason: ExclusionReason }[] | null;
  }>(
    `SELECT a.attempt_id, a.ordinal::text, a.created_at, a.candidate_digest, j.job,
            r.status, r.recorded_at,
            ${
              // Old rows' logs are never read; a check's output only for the newest finished one.
              newestFinished
                ? "jsonb_strip_nulls(jsonb_build_object('leftOut', r.result->'leftOut')) AS result, NULL AS projection"
                : `r.result - 'logs' - CASE WHEN a.ordinal = (SELECT max(f.ordinal) FROM attempt_results f
                                                               WHERE f.project_id = $1)
                                            THEN '' ELSE 'output' END AS result, r.projection`
            },
            s.selection_digest, s.included, s.excluded
       FROM attempts a
       JOIN runner_jobs j ON j.attempt_id = a.attempt_id
       LEFT JOIN attempt_results r ON r.attempt_id = a.attempt_id
       LEFT JOIN collab_candidate_selections s ON s.attempt_id = a.attempt_id
      WHERE a.project_id = $1
      ${newestFinished ? "AND r.attempt_id IS NOT NULL ORDER BY a.ordinal DESC LIMIT 1" : "ORDER BY a.ordinal"}`,
    [room.project_id],
  );
  const out: StoredAttempt[] = [];
  for (const r of res.rows) {
    // The stored job must still hash to the candidate it was prepared under (dispatch.ts).
    if (candidateDigest(r.job) !== r.candidate_digest) continue;
    out.push({
      attemptId: r.attempt_id,
      ordinal: toSeq(r.ordinal),
      createdAt: r.created_at,
      job: r.job,
      status: r.status,
      recordedAt: r.recorded_at,
      result: r.result,
      projection: r.projection,
      selectionDigest: r.selection_digest,
      included: r.included ?? [],
      excluded: r.excluded ?? [],
    });
  }
  return out;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

function checksOf(result: Record<string, unknown> | null): RoomCandidate["checks"] {
  const checks = (result?.["checks"] ?? []) as Record<string, unknown>[];
  return checks.map((c) => {
    const termination = c["termination"];
    return {
      checkId: String(c["checkId"]),
      result: String(c["result"]),
      exitCode: typeof c["exitCode"] === "number" ? c["exitCode"] : null,
      termination:
        typeof termination === "string"
          ? termination
          : typeof termination === "object" && termination !== null
            ? String((termination as { kind?: unknown }).kind)
            : null,
    };
  });
}

/** One failed check of the room and what later attempts made of it. */
interface ReplayedFailure {
  attemptId: string;
  ordinal: number;
  failedCheckIds: string[];
  cleared: boolean;
  clearedBy: string | null;
  reasons: string[];
}

type ClearanceCase = Parameters<typeof matchFailureClearances>[0]["cases"][number];

/** Failures the matcher cannot tell apart, decided once as `case`. */
interface AlikeFailures {
  readonly case: ClearanceCase;
  /** Each with where it and the last attempt that gave it its reasons stand in the history. */
  readonly members: { failure: ReplayedFailure; at: number; decidedAt: number }[];
}

// A check runs to its end, so newer work may have been saved by then (SOURCE_MOVED): what it
// found about the work it covered still counts, and a later pass of later work still clears. A
// result refused for its identity is skipped. Evidence the analysis merely refused as
// coverage-limited still goes to the matcher, which refuses it with its own stated reason.
const counts = (a: StoredAttempt) =>
  a.result !== null &&
  a.projection !== null &&
  !((a.projection["nonCurrentReasons"] ?? []) as { code?: unknown }[]).some(
    (r) => r.code !== "EVIDENCE_REFUSED" && r.code !== "SOURCE_MOVED",
  );

/**
 * The room's failed checks and which later attempt cleared each. A later failure is decided by the
 * same facts as an earlier one with the same checks, coverage and participants, so those are decided
 * once; and an attempt that can clear none of them is only asked for its reasons if it is the last
 * word. Deciding every failure against every attempt took seconds at 1,000 failures
 * (test/clearance-replay.test.ts holds this to the same answers).
 */
export function replayClearance(
  attempts: readonly StoredAttempt[],
  profile: CheckProfile,
): RoomVerification["failures"] {
  const failures: ReplayedFailure[] = [];
  const alike = new Map<string, AlikeFailures>();
  const mapped = new Map(profile.commands.map((c) => [c.checkId, [...c.acceptanceIds]]));

  /** Decides `groups` against attempt `at`, the `index`th of the history. */
  const decide = (a: StoredAttempt, index: number, groups: readonly [string, AlikeFailures][]) => {
    const excludedSessions = a.excluded.map((x) => x.sessionId);
    const position = {
      specRevision: a.job.specRevision,
      sequences: Object.fromEntries(a.job.participants.map((p) => [p.sessionId, p.sequence])),
    };
    const match = matchFailureClearances({
      evidence: demoExecutionEvidence({
        job: a.job,
        result: {
          ...a.result,
          status: candidateStatus(String(a.result?.["status"]), excludedSessions),
        },
        profile,
        excludedSessions,
      } as never),
      job: a.job,
      profile,
      ordering: { attemptId: a.attemptId, ordinal: a.ordinal, currentOrdinal: a.ordinal },
      evidencePosition: position,
      currentPosition: position,
      cases: groups.map(([, group]) => group.case),
    });
    if (!match.ok) return;
    const byId = new Map(groups.map((entry) => [entry[1].case.identity.findingId, entry]));
    for (const record of match.records) {
      const found = byId.get(record.findingId);
      if (found === undefined) continue;
      const [key, group] = found;
      const reasons = [...new Set(record.reasons.map((r) => r.code))];
      for (const member of group.members) {
        // Only a member that was already there, and has nothing from a later attempt.
        if (member.at >= index || member.decidedAt > index) continue;
        member.decidedAt = index;
        member.failure.reasons = record.cleared ? [] : reasons;
        if (record.cleared) {
          member.failure.cleared = true;
          member.failure.clearedBy = a.attemptId;
        }
      }
      if (record.cleared) alike.delete(key);
    }
  };

  for (const [index, a] of attempts.entries()) {
    if (!counts(a)) continue;
    // Clearing takes a complete run over every required session that passes each failed check.
    if (alike.size > 0 && a.excluded.length === 0) {
      const passed = new Set(
        checksOf(a.result)
          .filter((c) => c.result === "passed" && c.exitCode === 0)
          .map((c) => c.checkId),
      );
      const could = [...alike].filter(([, group]) =>
        group.case.failure.failedCheckIds.every((id) => passed.has(id)),
      );
      if (could.length > 0) decide(a, index, could);
    }
    const failedCheckIds = checksOf(a.result)
      .filter((c) => c.result === "failed")
      .map((c) => c.checkId);
    if (failedCheckIds.length === 0) continue;
    const failure: ReplayedFailure = {
      attemptId: a.attemptId,
      ordinal: a.ordinal,
      failedCheckIds,
      cleared: false,
      clearedBy: null,
      reasons: [],
    };
    failures.push(failure);
    const excludedSessions = a.excluded.map((x) => x.sessionId);
    const includedSessionIds = a.included.map((c) => c.sessionId);
    // decideFailureClearing reads nothing else of a failure: its criteria follow from these checks.
    const key = JSON.stringify([failedCheckIds, includedSessionIds, excludedSessions]);
    let group = alike.get(key);
    if (group === undefined) {
      const digest = candidateDigest(a.job);
      group = {
        case: {
          identity: { findingId: a.attemptId, version: 1 },
          persistedVersion: 1,
          failure: {
            candidateDigest: digest,
            attemptId: a.attemptId,
            failedCheckIds,
            uncoveredAcceptanceIds: [
              ...new Set(failedCheckIds.flatMap((id) => mapped.get(id) ?? [])),
            ],
            excludedSessions,
          },
          selection: {
            candidateDigest: digest,
            attemptId: a.attemptId,
            includedSessionIds,
            excludedSessionIds: excludedSessions,
          },
        },
        members: [],
      };
      alike.set(key, group);
    }
    group.members.push({ failure, at: index, decidedAt: -1 });
  }

  // What is still open says why, in the words of the last attempt after it that could be matched.
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const a = attempts[index] as StoredAttempt;
    const waiting = [...alike].filter(([, group]) =>
      group.members.some((m) => m.at < index && m.decidedAt < index),
    );
    if (waiting.length > 0 && counts(a)) decide(a, index, waiting);
  }
  return failures;
}

/** The room's latest check that has a result: what a session may finish on, if anything. */
const lastCompleted = (attempts: readonly StoredAttempt[]) =>
  attempts.findLast((a) => a.status !== null) ?? null;

/** The same snapshot through the same view: what `a` assembled is what `b` would. */
const sameWork = (a: Contribution | undefined, b: Contribution | undefined) =>
  a !== undefined && a.manifestHash === b?.manifestHash;

interface Refused {
  readonly message: string;
  readonly detail: string;
  /** A second detail that names saved files: only for who may read the report. */
  readonly leftOut?: string;
}

/** Why the companion could not send a file, in words. */
const NOT_SENT: Readonly<Record<string, string>> = {
  binary: "binary",
  file_too_large: "too large",
  credential_content: "holds a password or key",
  unreadable: "cannot be read",
  symlink: "a link",
  baseline_symlink: "a link",
  submodule: "a submodule",
};

/** How that detail starts; operations.ts keeps it from a connector that is not to have it. */
export const LEFT_OUT = "LEFT_OUT: ";

const notCurrent = (why: string): Refused => ({
  message: "you cannot finish on this check",
  detail: `NOT_CURRENT: ${why}`,
});

/**
 * Why `sessionId` cannot finish on `last`, or null when it can (PLAN §7.10). The check must be
 * complete, passing, of the room's present context, starting commit, epoch and check, and must
 * hold this session's newest work, unchanged: `fresh.included` leaves out work that is blocked,
 * not delivered, not present or declared against an older context. What others saved, or who
 * joined or left since, does not matter here: the finished work stays required, so the room passes
 * only once everybody's newest work passes with it.
 */
function cannotFinish(
  fresh: RoomSelection,
  last: StoredAttempt | null,
  sessionId: string,
): Refused | null {
  if (last === null) return notCurrent("no check of this room has finished yet");
  if (last.excluded.length > 0) {
    return {
      message: "the latest check is incomplete",
      detail: `INCOMPLETE: ${last.excluded.map((x) => `${x.sessionId} ${x.reason}`).join(", ")}`,
    };
  }
  if (last.status !== "passed") {
    const left = last.result?.["leftOut"] as Unchecked | undefined;
    const named =
      left?.paths
        .slice(0, 3)
        .map(({ path, why }) =>
          why === undefined ? path : `${path} (${NOT_SENT[why] ?? "could not be sent"})`,
        ) ?? [];
    const unsent = left?.paths.some((entry) => entry.why !== undefined) === true;
    const more = (left?.count ?? 0) - named.length;
    return {
      message: "the latest check has not passed",
      detail: `NOT_PASSED: ${last.status ?? "pending"}`,
      ...(left !== undefined && {
        leftOut:
          `${LEFT_OUT}the check did not look at ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}. ` +
          (unsent
            ? "Whoever saved a file that could not be sent can make it sendable or withdraw it, or whoever maintains the check can list it under `ignored`; "
            : "Whoever saved a file can withdraw it, or whoever maintains the check can have the check take it; ") +
          "status names whose they are",
      }),
    };
  }
  const { pins } = fresh;
  if (
    pins === null ||
    last.job.specRevision !== pins.specRevision ||
    last.job.baseCommit !== pins.baseCommit ||
    last.job.epochId !== pins.epochId ||
    // The check's digest covers its image.
    last.job.checkProfileDigest !== pins.checkProfileDigest
  ) {
    return notCurrent("the approved context, starting commit or check changed since that check");
  }
  // Equal view hashes are the same snapshot (the hash covers its sequence) seen through the same
  // hand-offs and withdrawals. Anything newer is another hash, or no entry here at all.
  if (
    !sameWork(
      fresh.included.find((c) => c.sessionId === sessionId),
      last.included.find((c) => c.sessionId === sessionId),
    )
  ) {
    const why = fresh.excluded.find((x) => x.sessionId === sessionId)?.reason;
    return notCurrent(
      `the candidate does not include your latest admitted snapshot${why === undefined ? "" : ` (${why})`}`,
    );
  }
  return null;
}

type CheckReport = NonNullable<NonNullable<RoomVerification["lastCompleted"]>["report"]>;

/** What is said of a result that holds no words of its own (one stored before they were kept). */
const NOT_PASSED: Record<string, string> = {
  failed: "the check did not pass",
  conflict: "the saved work cannot be combined",
  incomplete: "the check did not cover everything",
  cancelled: "it was stopped before it finished",
  setup_required: "the check could not be run",
};

/** The runner's lists of what it did not take from the saved work (apps/runner check-file.ts). */
interface Unchecked {
  readonly paths: readonly {
    readonly path: string;
    readonly sessions: readonly string[];
    /** Why the companion could not send it; absent for a file the check does not take. */
    readonly why?: string;
  }[];
  readonly count: number;
}

/** One such list as a report gives it, under `key` and, when not all are named, `more`. */
function uncheckedIn<K extends "leftOut" | "replaced">(
  result: Record<string, unknown>,
  key: K,
): Partial<Pick<CheckReport, K | `more${Capitalize<K>}`>> {
  const list = result[key] as Unchecked | undefined;
  if (list === undefined) return {};
  const more = list.count - list.paths.length;
  return {
    [key]: list.paths.map((entry) => ({ path: entry.path, sessionIds: entry.sessions })),
    ...(more > 0 && { [key === "leftOut" ? "moreLeftOut" : "moreReplaced"]: more }),
  } as Partial<Pick<CheckReport, K | `more${Capitalize<K>}`>>;
}

/**
 * What there is to say about the finished check `last`, from its stored result: why it did not
 * pass, and what of the saved work it did not take. Of a pass only the latter; else null.
 */
function reportOf(last: StoredAttempt): CheckReport | null {
  const status = candidateStatus(last.status as string, last.excluded);
  const result = last.result ?? {};
  const replaced = uncheckedIn(result, "replaced");
  if (status === "passed") return replaced.replaced === undefined ? null : replaced;
  const words = (key: string) =>
    typeof result[key] === "string" && result[key] !== "" ? (result[key] as string) : null;
  const clashes = (result["clashes"] ?? []) as { path: string; sessions: string[] }[];
  const more = Number(result["moreClashes"] ?? 0);
  const output = words("output");
  return {
    reason:
      words("reason") ??
      words("setupReason") ??
      (result["status"] === "passed"
        ? "it passed, but required work was left out"
        : (NOT_PASSED[status] ?? "the check did not pass")),
    ...(clashes.length > 0 && {
      files: clashes.map((c) => ({ path: c.path, sessionIds: c.sessions })),
    }),
    ...(more > 0 && { moreFiles: more }),
    ...uncheckedIn(result, "leftOut"),
    ...replaced,
    ...(output !== null && { output }),
    // Only a check that ran printed anything.
    ...(result["outputExpired"] === true && checksOf(result).length > 0 && { outputExpired: true }),
  };
}

type Trouble = "retrying" | "degraded";

const TROUBLE: Readonly<Record<Trouble, BoundaryProblem>> = {
  retrying: {
    code: "CHECK_NOT_STARTED",
    detail: "The check could not be started. It is tried again by itself.",
  },
  degraded: {
    code: "CHECK_GIVEN_UP",
    detail: "The check could not be started after several tries. The next save tries again.",
  },
};

export interface RoomVerificationView {
  readonly verification: RoomVerification;
  readonly candidate: Candidate | null;
  readonly findings: Finding[];
  readonly coverage: string[];
  readonly participants: DataStatus["participants"];
  readonly presence: ReadonlyMap<
    string,
    { presence: Presence; lastHeartbeatAt: string | null; captureBlocked?: CaptureBlockedReason }
  >;
  readonly retained: ReadonlyMap<
    string,
    { sequence: number; manifestHash: string; candidateId: string | null }
  >;
}

/**
 * The room's verification read now, in the caller's snapshot (roomStatus). A candidate is
 * `current` only while it is the room's current attempt AND a fresh selection equals the one it
 * was prepared from; `stale` when its inputs moved; older attempts are `historical`. complete_*
 * only for a current candidate that excluded nothing required.
 */
export async function roomVerificationView(
  db: Queryable,
  room: RoomRow,
  checks: Pick<RoomChecks, "configured" | "reachable" | "waiting"> | undefined,
  /** What this server's line and scheduler hold for the room, and the session asking, if one is. */
  {
    turn,
    trouble,
    sessionId,
  }: { turn?: Turn | undefined; trouble?: Trouble | undefined; sessionId?: string } = {},
): Promise<RoomVerificationView> {
  const fresh = await selectRoom(db, room);
  const presence = new Map(
    fresh.facts.map((p) => [
      p.sessionId,
      {
        presence: presenceOf(p.heartbeatAgeMs),
        lastHeartbeatAt: p.lastHeartbeatAt === null ? null : p.lastHeartbeatAt.toISOString(),
        // Only while the block still counts: not for a superseded or unrequired leaver.
        ...(blocked(p) &&
          fresh.required.includes(p.sessionId) && {
            captureBlocked: p.captureBlocked ?? "not_delivered",
          }),
      },
    ]),
  );
  const retained = new Map(
    fresh.facts.flatMap((p) =>
      p.retained === null
        ? []
        : [
            [
              p.sessionId,
              {
                sequence: p.retained.sequence,
                manifestHash: p.retained.manifestHash,
                candidateId: p.retained.attemptId,
              },
            ] as const,
          ],
    ),
  );
  const cursor = await db.query<{ current_attempt_id: string | null }>(
    "SELECT current_attempt_id FROM project_attempt_cursor WHERE project_id = $1",
    [room.project_id],
  );
  const currentId = cursor.rows[0]?.current_attempt_id ?? null;
  const attempts = await storedAttempts(db, room);
  const current = attempts.find((a) => a.attemptId === currentId) ?? null;
  const profile = fresh.pins === null ? null : await pinnedProfile(db, room);
  const approvedProfile = profile !== null && !("code" in profile) ? profile.profile : null;

  // Per project: this server checks a room only with the check configured for its project, and
  // only while that is still the check the room was pinned to.
  // With the checks service silent nothing is confirmed: that is its own reason, never "no check",
  // and a pass is not shown as current.
  // `configured` first, so that a service going silent between the two reads counts as silent.
  const configured = checks?.configured(room.pilot_project_id);
  const unconfirmed = checks !== undefined && !checks.reachable();
  const ready =
    unconfirmed ||
    (configured !== undefined &&
      (fresh.pins === null || fresh.pins.checkProfileDigest === configured.digest));
  const reasons: BoundaryProblem[] = [...fresh.setup];
  if (unconfirmed) reasons.push({ code: "CHECKS_UNREACHABLE", detail: UNREACHABLE });
  const waits = checks?.waiting(room.pilot_project_id) ?? null;
  if (waits !== null) reasons.push({ code: "CHECKS_WAITING", detail: waits });
  if (!ready) {
    reasons.push(
      setupProblem(
        configured === undefined
          ? "no check is configured for this project on this server (the checks file)"
          : "the configured check is not the one this room was set up with",
      ),
    );
  }

  let candidate: RoomCandidate | null = null;
  if (current !== null) {
    const currency =
      current.selectionDigest !== null && current.selectionDigest === fresh.digest
        ? "current"
        : "stale";
    const projection = current.projection;
    const authoritative =
      !unconfirmed && currency === "current" && projection?.["current"] === true;
    const covered = authoritative ? strings(projection?.["coveredAcceptanceIds"]) : [];
    const mappedIds = [
      ...new Set(approvedProfile?.commands.flatMap((c) => [...c.acceptanceIds]) ?? []),
    ].toSorted();
    candidate = {
      attemptId: current.attemptId,
      ordinal: current.ordinal,
      candidateDigest: candidateDigest(current.job),
      currency,
      status: (current.status ?? "pending") as RoomCandidate["status"],
      specRevision: current.job.specRevision,
      epochId: current.job.epochId,
      baseCommit: current.job.baseCommit,
      checkProfileDigest: current.job.checkProfileDigest,
      runnerImageDigest: current.job.runnerImageDigest,
      included: current.included.map((c) => ({
        sessionId: c.sessionId,
        sequence: c.sequence,
        manifestHash: c.manifestHash,
        retained: c.retained,
        ...(c.rawManifestHash === undefined ? {} : { rawManifestHash: c.rawManifestHash }),
        ...(c.removedPaths === undefined
          ? {}
          : {
              removedPaths: c.removedPaths.slice(0, 128),
              removedPathCount: c.removedPaths.length,
            }),
      })),
      excluded: current.excluded,
      // A failure over part of the files is still a failure.
      coverageLimited:
        current.excluded.length > 0 ||
        (current.status === "incomplete" && current.result?.["leftOut"] !== undefined),
      checks: checksOf(current.result),
      coveredAcceptanceIds: covered,
      observedPassedAcceptanceIds: strings(projection?.["observedPassedAcceptanceIds"]),
      uncoveredAcceptanceIds: mappedIds.filter((id) => !covered.includes(id)),
      setupReason:
        typeof current.result?.["setupReason"] === "string"
          ? (current.result["setupReason"] as string)
          : null,
    };
  }

  const state: RoomVerification["state"] =
    fresh.pins === null || !ready
      ? "setup_required"
      : candidate === null
        ? fresh.included.length === 0
          ? "awaiting_participants"
          : "pending"
        : candidate.currency === "stale"
          ? "stale"
          : candidate.status === "pending"
            ? "pending"
            : candidate.status === "setup_required"
              ? "setup_required"
              : candidate.coverageLimited
                ? "incomplete"
                : candidate.status === "passed"
                  ? unconfirmed
                    ? "pending"
                    : "complete_passed"
                  : candidate.status === "failed"
                    ? "complete_failed"
                    : "incomplete";
  if (candidate?.setupReason) reasons.push(setupProblem(candidate.setupReason));
  // Only while a check is owed: a scheduler in trouble says nothing against a finished one.
  if (trouble !== undefined && (state === "pending" || state === "stale")) {
    reasons.push(TROUBLE[trouble]);
  }
  for (const x of candidate?.currency === "current" ? candidate.excluded : fresh.excluded) {
    reasons.push({ code: "EXCLUDED", detail: `${x.sessionId}: ${x.reason}` });
  }

  const last = lastCompleted(attempts);
  const report = last === null ? null : reportOf(last);
  const covered = new Map(last?.included.map((c) => [c.sessionId, c]) ?? []);
  /** Saved after what `last` covered: said only when it is known, never for being away. */
  const savedSince = (p: ParticipantFacts) => {
    const held = covered.get(p.sessionId)?.sequence;
    if (blocked(p)) return true;
    if (held !== undefined) return (p.latest?.sequence ?? held) > held;
    // Not in that check at all: known to be later only if there was nothing then, or they joined.
    const then = last?.excluded.find((x) => x.sessionId === p.sessionId);
    return p.latest !== null && (then === undefined || then.reason === "no_snapshot");
  };
  const verification: RoomVerification = {
    state,
    // Never how many others wait: that is other companies' business.
    // With the service silent nothing is being checked; a run that waits for space is waiting.
    check:
      turn === undefined || unconfirmed
        ? null
        : { state: waits === null ? turn.state : "waiting", since: turn.since.toISOString() },
    lastCompleted:
      last === null || last.recordedAt === null
        ? null
        : {
            attemptId: last.attemptId,
            ordinal: last.ordinal,
            status: candidateStatus(last.status as string, last.excluded) as NonNullable<
              RoomVerification["lastCompleted"]
            >["status"],
            recordedAt: last.recordedAt.toISOString(),
            currency: last.selectionDigest === fresh.digest ? "current" : "earlier",
            covers: [...covered.keys()],
            newer: fresh.facts
              .filter((p) => fresh.required.includes(p.sessionId) && savedSince(p))
              .map((p) => p.sessionId),
            ...(report !== null && { report }),
          },
    ...(sessionId !== undefined && {
      finishCandidateId:
        room.state === "open" &&
        fresh.facts.some((p) => p.sessionId === sessionId && p.state === "active") &&
        cannotFinish(fresh, last, sessionId) === null
          ? (last?.attemptId ?? null)
          : null,
    }),
    reasons,
    required: [...fresh.required],
    candidate,
    failures: approvedProfile === null ? [] : replayClearance(attempts, approvedProfile),
    history: attempts
      .filter((a) => a.attemptId !== currentId)
      .toReversed()
      .slice(0, 10)
      .map((a) => ({
        attemptId: a.attemptId,
        ordinal: a.ordinal,
        status: a.status ?? "pending",
        currency: "historical" as const,
      })),
  };

  const includedNow = new Map(
    (candidate?.currency === "current" ? candidate.included : []).map((c) => [c.sessionId, c]),
  );
  const excludedNow = new Map(fresh.excluded.map((x) => [x.sessionId, x.reason]));
  const participants = fresh.facts.map((p) => {
    const included = includedNow.get(p.sessionId);
    const latest = p.retained?.sequence ?? p.latest?.sequence ?? null;
    return {
      sessionId: p.sessionId,
      fresh: included !== undefined && included.sequence === latest,
      included: included !== undefined,
      reason:
        included !== undefined
          ? included.retained
            ? "included (retained final snapshot)"
            : "included"
          : (excludedNow.get(p.sessionId) ??
            (p.state === "left" && p.retained === null
              ? "left with no admitted snapshot; not required"
              : p.retained !== null && !fresh.required.includes(p.sessionId)
                ? "retained while capture-blocked, superseded by this member's later participation; not required"
                : "not in the current candidate")),
      snapshotSequence: latest,
    };
  });

  const findings: Finding[] = [
    ...(candidate?.currency === "current" && Array.isArray(current?.projection?.["findings"])
      ? (current.projection["findings"] as Finding[])
      : []),
    ...(await staleOwnerFindings(
      db,
      room,
      fresh.facts,
      candidate?.currency === "current" ? candidate.attemptId : null,
    )),
  ];
  const wireCandidate: Candidate | null =
    candidate === null
      ? null
      : {
          id: candidate.attemptId,
          epochId: candidate.epochId,
          specRevision: candidate.specRevision,
          snapshotHashes: candidate.included.map((c) => c.manifestHash),
          checkProfileDigest: candidate.checkProfileDigest,
          policyVersion: "0.2.0",
          status:
            candidate.status === "pending"
              ? "queued"
              : (candidateStatus(candidate.status, candidate.excluded) as Candidate["status"]),
          coverage: candidate.coveredAcceptanceIds,
          excludedSessions: candidate.excluded.map((x) => x.sessionId),
          createdAt: (current?.createdAt ?? new Date()).toISOString(),
          runnerImageDigest: candidate.runnerImageDigest,
        };
  return {
    verification,
    candidate: wireCandidate,
    findings,
    coverage: candidate?.coveredAcceptanceIds ?? [],
    participants,
    presence,
    retained,
  };
}

/* -------------------------------------------------------------------------- */
/* finish                                                                       */
/* -------------------------------------------------------------------------- */

/** The device's most recent participant that has not left, in any room of its project. */
async function latestParticipant(
  db: Queryable,
  actor: DeviceActor,
): Promise<{ participant: ParticipantRow; roomId: string } | null> {
  const res = await db.query<ParticipantRow>(
    `SELECT p.id, p.room_id, p.device_id, p.member_id, p.state
       FROM collab_participants p JOIN collab_rooms r ON r.id = p.room_id
      WHERE p.device_id = $1 AND r.pilot_project_id = $2 AND p.state <> 'left'
      ORDER BY p.joined_at DESC, p.id DESC LIMIT 1`,
    [actor.deviceId, actor.projectId],
  );
  const row = res.rows[0];
  return row === undefined ? null : { participant: row, roomId: row.room_id };
}

/**
 * finish (PLAN §7.10): only against the room's latest COMPLETED check, when it was complete,
 * passed and holds the caller's newest work (`cannotFinish`); that exact snapshot becomes the
 * retained contribution.
 * Ledgered under the room lock; the selection is recomputed inside that lock so no admission can
 * slip between the check and the pin. Claims are untouched (release and handoff are later scope).
 */
export async function finishParticipant(
  pool: Pool,
  actor: DeviceActor,
  input: OperationInput,
): Promise<OperationOutcome<DataFinish> & { readonly roomId: string }> {
  const found = await latestParticipant(pool, actor);
  if (found === null) {
    throw new CollabRefusal("NOT_FOUND", "no such participant in a room of this project");
  }
  return withRoomLock(pool, found.roomId, actor.userId, async (db) => {
    const { replayed, response } = await runLedgered(
      db,
      {
        actorDeviceId: actor.deviceId,
        operation: "finish",
        requestId: input.requestId,
        roomId: found.roomId,
      },
      input,
      () => performFinish(db, actor, found.roomId, input),
    );
    const room = await freshRoom(db, found.roomId);
    if (!replayed) return { data: response, revision: toSeq(room.revision), roomId: room.id };
    const now = await latestParticipant(db, actor);
    return {
      data: {
        ...response,
        replayed: true,
        current: {
          binding: now === null ? null : await bindingOf(db, now.participant, room),
          eventCursor: toSeq(room.last_event_seq),
        },
      },
      revision: toSeq(room.revision),
      roomId: room.id,
    };
  });
}

async function performFinish(
  db: PoolClient,
  actor: DeviceActor,
  roomId: string,
  input: OperationInput,
): Promise<DataFinish> {
  const room = await freshRoom(db, roomId);
  const mine = await db.query<ParticipantRow>(
    `SELECT id, room_id, device_id, member_id, state FROM collab_participants
      WHERE room_id = $1 AND device_id = $2 AND state = 'active' FOR UPDATE`,
    [roomId, actor.deviceId],
  );
  const participant = mine.rows[0];
  if (
    participant === undefined ||
    (input.projectId !== null && input.projectId !== room.project_id) ||
    (input.sessionId !== null && input.sessionId !== wireId.participant(participant.id))
  ) {
    throw new CollabRefusal("NOT_FOUND", "no such active participant in this room");
  }
  const candidateId = String(input.args["candidateId"]);
  // Under the room lock: no admission, decision or result of this room lands between here and the
  // pin, and this participant's heartbeats wait for the row taken above.
  const last = lastCompleted(await storedAttempts(db, room, true));
  const fresh = await selectRoom(db, room);
  const sessionId = wireId.participant(participant.id);
  const refused =
    last !== null && last.attemptId !== candidateId
      ? {
          message: "you cannot finish on this check",
          detail: `NOT_CURRENT: ${candidateId} is not the room's latest finished check`,
        }
      : cannotFinish(fresh, last, sessionId);
  if (refused !== null) {
    throw new CollabRefusal("CONFLICT", refused.message, [
      refused.detail,
      ...(actor.authority === "viewer" || !("leftOut" in refused)
        ? []
        : [refused.leftOut as string]),
    ]);
  }
  const self = fresh.included.find((c) => c.sessionId === sessionId) as Contribution;

  // The retained snapshot is the raw one; a view is derived from it and its recorded transfers.
  const finalHash = self.rawManifestHash ?? self.manifestHash;
  await db.query(
    `INSERT INTO collab_contributions
       (participant_id, room_id, project_id, session_id, final_sequence, final_manifest_hash,
        final_attempt_id, retained_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'finish')
     ON CONFLICT (participant_id) DO UPDATE
       SET final_sequence = EXCLUDED.final_sequence,
           final_manifest_hash = EXCLUDED.final_manifest_hash,
           final_attempt_id = EXCLUDED.final_attempt_id, retained_by = 'finish'`,
    [
      participant.id,
      roomId,
      room.project_id,
      self.sessionId,
      String(self.sequence),
      finalHash,
      candidateId,
    ],
  );
  await db.query(
    "UPDATE collab_participants SET state = 'finished', ended_at = now() WHERE id = $1",
    [participant.id],
  );
  await db.query("UPDATE collab_rooms SET revision = revision + 1 WHERE id = $1", [roomId]);
  const after = await freshRoom(db, roomId);
  const subjectRef = `participant:${self.sessionId}`;
  for (const [type, summary] of [
    ["participant.finished", "A participant finished"],
    ["contribution.retained", "A finished participant's final snapshot is retained in the room"],
  ] as const) {
    await appendEvent(db, roomId, {
      type,
      audience: { kind: "all" },
      subjectRef,
      revision: toSeq(after.revision),
      summary,
      payload: { participantId: self.sessionId, sequence: self.sequence, candidateId },
    });
  }
  const finished = await freshRoom(db, roomId);
  return {
    binding: await bindingOf(db, { ...participant, state: "finished" }, finished),
    eventCursor: toSeq(finished.last_event_seq),
    retained: { sequence: self.sequence, manifestHash: finalHash, candidateId },
    replayed: false,
    current: null,
  };
}
