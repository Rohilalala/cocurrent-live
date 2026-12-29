/**
 * CC-021: which rows of each table belong to a project, a company or a person, and which columns
 * may leave the database. Data only: `export-cli.ts` reads it, the CC-023 fixture cleanup deletes
 * by it. A test fails when a table is missing from it.
 *
 * The filters name id sets that the CALLER defines (CTEs in the export, temporary tables in the
 * cleanup), so one filter serves callers that mean different things by "this tenant":
 *
 *   x_orgs, x_projects    companies and pilot projects in scope (a project export has no company)
 *   x_rooms (id, ws)      their rooms, and each room's verification workspace id
 *   x_participants, x_devices, x_sessions
 *   x_users               people the rows name
 *   x_own_users           people whose whole account is in scope (none in a tenant export)
 *   x_scopes              settings scopes: companies, projects, teams, and owned people
 */

export interface TableScope {
  readonly table: string;
  /** Project and company scope; null when the table holds nothing of a tenant. */
  readonly tenant: string | null;
  /** Person scope: what the person wrote or what is about them; null when nothing is. */
  readonly person: string | null;
}

const O = "(SELECT id FROM x_orgs)";
const P = "(SELECT id FROM x_projects)";
const R = "(SELECT id FROM x_rooms)";
const WS = "(SELECT ws FROM x_rooms)";
const PT = "(SELECT id FROM x_participants)";
/** A participant's id as snapshots know it (`wireId.participant`). */
const WPT = "(SELECT 'pt.' || id::text FROM x_participants)";
const D = "(SELECT id FROM x_devices)";
const U = "(SELECT id FROM x_users)";
const SCOPES = "(SELECT id FROM x_scopes)";
const THREADS = `(SELECT id FROM pilot_threads WHERE project_id IN ${P})`;
const PROPOSALS = `(SELECT id FROM pilot_proposals WHERE project_id IN ${P})`;

const t = (table: string, tenant: string | null, person: string | null): TableScope => ({
  table,
  tenant,
  person,
});
/** `column` names the person, in a project they can see. */
const by = (column: string, project = "project_id"): string =>
  `${column} IN ${U} AND ${project} IN ${P}`;

/** Children before parents (no foreign key cascades): deleting in this order works. */
export const DATA_MAP: readonly TableScope[] = [
  // The migration ledger: the installation's, nobody's data.
  t("cocurrent_migrations", null, null),
  // Which things are deleted (delete-cli.ts): the installation's record, ids only, and it has to
  // outlive what it names.
  t("cocurrent_deletions", null, null),
  t(
    "collab_acks",
    `participant_id IN ${PT} OR device_id IN ${D}`,
    `participant_id IN ${PT} OR device_id IN ${D}`,
  ),
  t("collab_transport_receipts", `participant_id IN ${PT}`, `participant_id IN ${PT}`),
  t("collab_session_outputs", `participant_id IN ${PT} OR device_id IN ${D}`, `device_id IN ${D}`),
  t("collab_session_resets", `device_id IN ${D}`, `device_id IN ${D}`),
  t(
    "collab_findings",
    `room_id IN ${R}`,
    `participant_a IN ${PT} OR participant_b IN ${PT}`,
  ),
  t("collab_pairs", `room_id IN ${R}`, `participant_a IN ${PT} OR participant_b IN ${PT}`),
  t("collab_changes", `room_id IN ${R}`, `participant_id IN ${PT}`),
  t("collab_versions", `room_id IN ${R}`, `participant_id IN ${PT}`),
  t("collab_contribution_views", `project_id IN ${WS}`, `session_id IN ${WPT}`),
  t("collab_contributions", `room_id IN ${R}`, `participant_id IN ${PT}`),
  // Verification combines several people's work, so none of it is one person's.
  t("collab_candidate_selections", `room_id IN ${R}`, null),
  t("pending_dispatches", `project_id IN ${WS}`, null),
  t("attempt_results", `project_id IN ${WS}`, null),
  t("project_attempt_cursor", `project_id IN ${WS}`, null),
  t("runner_jobs", `project_id IN ${WS}`, null),
  t("attempts", `project_id IN ${WS}`, null),
  t("collab_handoffs", `room_id IN ${R}`, `from_participant_id IN ${PT}`),
  t("collab_plan_steps", `room_id IN ${R}`, `owner_participant_id IN ${PT}`),
  t("collab_claims", `room_id IN ${R}`, `owner_participant_id IN ${PT}`),
  t("collab_intents", `participant_id IN ${PT}`, `participant_id IN ${PT}`),
  t("collab_intent_requests", `participant_id IN ${PT}`, `participant_id IN ${PT}`),
  t("collab_messages", `room_id IN ${R}`, `from_participant_id IN ${PT}`),
  // Stored server responses and room events can carry other people's content.
  t("collab_request_ledger", `room_id IN ${R} OR actor_device_id IN ${D}`, null),
  t("collab_events", `room_id IN ${R}`, null),
  t("session_snapshots", `project_id IN ${WS}`, `session_id IN ${WPT}`),
  t("collab_participants", `room_id IN ${R}`, `id IN ${PT}`),
  t(
    "collab_rooms",
    `id IN ${R}`,
    `id IN (SELECT room_id FROM collab_participants WHERE id IN ${PT})`,
  ),
  t("projects", `id IN ${WS}`, null),
  t("pilot_context_deliveries", `device_id IN ${D}`, `device_id IN ${D}`),
  t("pilot_session_activity", `project_id IN ${P} OR device_id IN ${D}`, `device_id IN ${D}`),
  t("pilot_device_pairings", `project_id IN ${P}`, by("approved_by")),
  t("pilot_device_records", `project_id IN ${P}`, `id IN ${D}`),
  // Keys are `<kind>:<device, user or session id>` and `login:<username>:<address>`. A sign-in
  // bucket is the person's, never a company's.
  t(
    "pilot_rate_limits",
    `split_part(bucket_key, ':', 2) IN (SELECT id::text FROM x_devices)`,
    `split_part(bucket_key, ':', 2) IN (SELECT id::text FROM x_devices UNION SELECT id::text FROM x_users
       UNION SELECT id::text FROM x_sessions)
     OR (split_part(bucket_key, ':', 1) = 'login' AND lower(split_part(bucket_key, ':', 2))
         IN (SELECT username_key FROM pilot_users WHERE id IN ${U}))`,
  ),
  t(
    "pilot_proposal_reviews",
    `proposal_id IN ${PROPOSALS}`,
    `proposal_id IN ${PROPOSALS} AND (reviewer_id IN ${U}
       OR proposal_id IN (SELECT id FROM pilot_proposals WHERE author_id IN ${U}))`,
  ),
  t("pilot_proposals", `project_id IN ${P}`, by("author_id")),
  t("pilot_notes", `project_id IN ${P}`, by("author_id")),
  t(
    "pilot_thread_messages",
    `thread_id IN ${THREADS}`,
    `author_id IN ${U} AND thread_id IN ${THREADS}`,
  ),
  t("pilot_thread_reads", `thread_id IN ${THREADS}`, `user_id IN ${U} AND thread_id IN ${THREADS}`),
  t("pilot_threads", `project_id IN ${P}`, by("created_by")),
  t("pilot_files", `project_id IN ${P}`, by("uploader_id")),
  t("pilot_knowledge_revisions", `project_id IN ${P}`, by("published_by")),
  // The person's own message, also where the request was never granted.
  t("pilot_project_access_requests", `project_id IN ${P}`, `user_id IN ${U}`),
  t(
    "pilot_activity",
    `project_id IN ${P}`,
    `project_id IN ${P} AND actor_id IN (SELECT id FROM x_users UNION SELECT id FROM x_devices)`,
  ),
  t(
    "collab_lead_appointments",
    `pilot_project_id IN ${P}`,
    `pilot_project_id IN ${P}
       AND (lead_user_id IN ${U} OR previous_lead_user_id IN ${U} OR appointed_by IN ${U})`,
  ),
  t("collab_project_leads", `pilot_project_id IN ${P}`, by("lead_user_id", "pilot_project_id")),
  t("collab_spec_drafts", `pilot_project_id IN ${P}`, by("author_user_id", "pilot_project_id")),
  t(
    "collab_spec_revisions",
    `pilot_project_id IN ${P}`,
    by("approved_by_user", "pilot_project_id"),
  ),
  t(
    "collab_spec_proposals",
    `pilot_project_id IN ${P}`,
    by("submitted_by_user", "pilot_project_id"),
  ),
  t("collab_spec_documents", `pilot_project_id IN ${P}`, by("created_by", "pilot_project_id")),
  t(
    "collab_check_profiles",
    `pilot_project_id IN ${P}`,
    by("submitted_by_user", "pilot_project_id"),
  ),
  // Ids, role and dates only, so a removed membership is still the person's own record.
  t("pilot_membership_records", `project_id IN ${P}`, `user_id IN ${U}`),
  t("pilot_settings", `scope_id IN ${SCOPES}`, `scope = 'user' AND scope_id IN ${U}`),
  t(
    "pilot_settings_history",
    `scope_id IN ${SCOPES}`,
    `changed_by IN ${U} AND scope_id IN ${SCOPES}`,
  ),
  t("pilot_project_records", `id IN ${P}`, `id IN ${P}`),
  t("pilot_team_members", `organization_id IN ${O}`, `user_id IN ${U}`),
  t("pilot_team_managers", `organization_id IN ${O}`, `user_id IN ${U}`),
  t("pilot_teams", `organization_id IN ${O}`, null),
  t(
    "pilot_operator_actions",
    `organization_id IN ${O}`,
    `target_user_id IN ${U} OR actor_user_id IN ${U}`,
  ),
  // A person export has what that person did, not what was done to them.
  t("pilot_company_history", `organization_id IN ${O}`, `actor_user_id IN ${U}`),
  t("pilot_company_member_records", `organization_id IN ${O}`, `user_id IN ${U}`),
  t("pilot_organization_records", `id IN ${O}`, `id IN ${O}`),
  t("pilot_sessions", "user_id IN (SELECT id FROM x_own_users)", `user_id IN ${U}`),
  t("pilot_users", `id IN ${U}`, `id IN ${U}`),
];

const UUID_REF = "^[a-z_.:]+[:.]([a-z]+\\.)?[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$";

/**
 * What the purge of a project or company (delete-cli.ts) does NOT delete, though `tenant` assigns
 * it to the scope: audit rows stay (who, what kind of act, when) and lose their content, and the
 * project and company rows stay as nameless rows those audit rows point at. The value is the SET
 * clause; null changes nothing. Every other table with a tenant filter is deleted.
 */
export const PURGE_KEEPS: Readonly<Record<string, string | null>> = {
  pilot_activity: `actor_label = 'removed', detail = '{}'::jsonb,
    subject_ref = CASE WHEN subject_ref ~ '${UUID_REF}' OR subject_ref ~ '^spec:rev\\.[0-9]+$'
      THEN subject_ref ELSE split_part(subject_ref, ':', 1) || ':removed' END`,
  pilot_settings_history: "before = '{}'::jsonb, after = '{}'::jsonb",
  pilot_company_history: "team_name = NULL, old_team_name = NULL",
  pilot_proposal_reviews: "reason = 'removed'",
  // Ids, kinds and times only.
  pilot_operator_actions: null,
  collab_lead_appointments: null,
  pilot_project_records: "name = 'Deleted project ' || id, name_key = 'deleted project ' || id",
  pilot_organization_records:
    "name = 'Deleted company ' || id, name_key = 'deleted company ' || id",
};

/**
 * The column rule: a column whose NAME could be a verifier's never leaves, unless it is listed
 * here. A new `*_hash`, `*_secret`, `*_code` or `*_key` column is therefore left out until someone
 * decides otherwise, while any other new column is exported without an edit.
 */
const VERIFIER_NAME =
  /password|passwd|secret|token|credential|verifier|salt|hash|sha256|digest|signature|nonce|code|key|otp|pin/i;

/** Content digests and lookup keys that look like verifiers and are not. */
const NOT_VERIFIERS = new Set([
  "attempt_results.candidate_digest",
  "attempts.candidate_digest",
  "attempts.request_digest",
  "collab_acks.bundle_hash",
  "collab_acks.session_key",
  "collab_candidate_selections.selection_digest",
  "collab_check_profiles.profile_digest",
  "collab_contribution_views.raw_manifest_hash",
  "collab_contribution_views.view_hash",
  "collab_contributions.final_manifest_hash",
  // A finding's identity: kind, files and name.
  "collab_findings.key",
  "collab_handoffs.checkpoint_manifest_hash",
  "collab_handoffs.checkpoint_scope_digest",
  "collab_handoffs.receiver_manifest_hash",
  "collab_request_ledger.body_hash",
  "collab_session_outputs.bundle_hash",
  "collab_session_outputs.session_key",
  "collab_session_resets.bundle_hash",
  "collab_session_resets.session_key",
  "collab_spec_documents.sha256",
  "collab_spec_proposals.graph_hash",
  "collab_spec_proposals.proposal_digest",
  "collab_spec_proposals.source_manifest_hash",
  "collab_spec_revisions.graph_hash",
  "collab_spec_revisions.proposal_digest",
  "collab_spec_revisions.source_manifest_hash",
  "pilot_context_deliveries.bundle_hash",
  "pilot_files.audience_role_keys",
  "pilot_files.sha256",
  "pilot_notes.audience_role_keys",
  "pilot_organization_records.name_key",
  "pilot_project_records.name_key",
  "pilot_rate_limits.bucket_key",
  "pilot_session_activity.prepared_bundle_hash",
  "pilot_session_activity.session_key",
  "pilot_users.username_key",
  "runner_jobs.candidate_digest",
  "runner_jobs.job_digest",
  "session_snapshots.manifest_hash",
  // Added by migration 0020 (PR #42): the digest of an admitted manifest.
  "session_snapshots.capture_digest",
]);

/** Not verifiers, and not the data's either: paths on the server. */
const SERVER_ONLY = new Set(["session_snapshots.blobs_dir"]);

export const exportableColumn = (table: string, column: string): boolean =>
  !SERVER_ONLY.has(`${table}.${column}`) &&
  (NOT_VERIFIERS.has(`${table}.${column}`) || !VERIFIER_NAME.test(column));

/** Tables no migration creates and no export reads: `infra/backup.sh` makes this one on a restore. */
export const UNMAPPED_TABLES: readonly string[] = ["cocurrent_restore_overrides"];

/**
 * What a company or project export holds back: content a PM of the project cannot read in the
 * product. A person's own export holds only their own, so nothing of theirs is held back from it.
 */
export interface HeldBack {
  /** The rows it applies to. */
  readonly when: string;
  /** The columns such a row keeps; every other, a new one included, is left out. */
  readonly keep?: readonly string[];
  /** Columns rewritten on such a row. */
  readonly replace?: Readonly<Record<string, string>>;
}

/**
 * A private upload, or one shared with some task roles only, that is not the person's own being
 * exported. This one applies to a person export too (they see no one else's).
 */
export const HIDDEN_UPLOAD = `(visibility = 'private' OR audience_kind = 'roles')
  AND uploader_id NOT IN (SELECT id FROM x_own_users)`;

export const UPLOADS: HeldBack = {
  when: HIDDEN_UPLOAD,
  keep: ["id", "project_id", "byte_size", "uploader_id", "visibility"],
};

/**
 * The id a `subject_ref` of the form `<prefix><uuid>` names, else null. A rule looks that one row
 * up: comparing against the installation's whole list would cost every export for every tenant's
 * volume.
 */
const subjectId = (prefix: string): string =>
  `CASE WHEN subject_ref ~ '^${prefix.replace(".", "\\.")}[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$'
    THEN substr(subject_ref, ${String(prefix.length + 1)})::uuid END`;

/** The activity log once repeated the filename of an upload that not everyone can see. */
export const ACTIVITY: HeldBack = {
  when: `EXISTS (SELECT 1 FROM pilot_files WHERE id = ${subjectId("file:")} AND ${HIDDEN_UPLOAD})`,
  replace: { detail: "detail - 'filename'" },
};

export const TENANT_HELD_BACK: Readonly<Record<string, HeldBack>> = {
  // A message to one participant or one task role is read by its addressees and the approver.
  collab_messages: {
    when: "to_kind <> 'room'",
    keep: [
      "id",
      "room_id",
      "seq",
      "from_participant_id",
      "to_kind",
      "to_participant_id",
      "to_task_role",
      "audience_participant_ids",
      "created_at",
    ],
  },
  // The stored answer to a send or a resolve repeats the message and its state, a short body can
  // be guessed against the hash of the request, and the device that asked shows who resolved.
  collab_request_ledger: {
    when: "operation = 'message' AND (response #>> '{message,to,kind}') IS DISTINCT FROM 'room'",
    keep: ["room_id", "operation", "created_at"],
  },
  // The events of such a message name it, its kind and that it was resolved.
  collab_events: {
    when: `EXISTS (SELECT 1 FROM collab_messages
      WHERE id = ${subjectId("message:msg.")} AND to_kind <> 'room')`,
    keep: ["room_id", "seq", "created_at"],
  },
  // An engineer's share with their team; a PM's browser lists every PM and admin note.
  pilot_notes: {
    when: "audience_kind = 'team' AND author_authority = 'engineer'",
    keep: ["id", "project_id", "author_id", "audience_kind", "audience_team_id", "created_at"],
  },
  // Shown only to the device that sent it.
  collab_session_resets: { when: "true", replace: { reason: "NULL::text" } },
  // Members see check results, never the runner's output.
  attempt_results: { when: "true", replace: { result: "result - 'logs' - 'output'" } },
  // Members see check names, never the commands.
  collab_check_profiles: {
    when: "true",
    replace: {
      profile:
        "jsonb_build_object('checkIds', jsonb_path_query_array(profile, '$.commands[*].checkId'))",
    },
  },
};
