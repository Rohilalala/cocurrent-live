/**
 * Frozen wire contract for the pilot demo platform (`/pilot/v1`).
 *
 * This file is the single source of truth shared by apps/server, apps/dashboard and
 * the local connector. Types here describe the JSON on the wire, nothing else:
 * no database rows, no secrets, no server-internal state.
 *
 * These types are DISTINCT from the existing verification contracts in this
 * package. A pilot knowledge graph is not the approved verification graph, a
 * pilot context bundle is not an approved context, and `contextRevision` is not
 * the verification spec revision.
 */

/* ------------------------------------------------------------------ envelope */

export interface PilotOk<T> {
  readonly ok: true;
  readonly data: T;
}

export interface PilotErrorBody {
  readonly code: PilotErrorCode;
  readonly message: string;
  readonly requestId: string;
  /** Optional actionable detail. Never a stack trace, path or credential. */
  readonly details?: readonly string[];
}

export interface PilotErr {
  readonly ok: false;
  readonly error: PilotErrorBody;
}

export type PilotResponse<T> = PilotOk<T> | PilotErr;

export const PILOT_ERROR_CODES = [
  "INVALID_INPUT",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "PAYLOAD_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "CONTEXT_TOO_LARGE",
  "INTERNAL",
] as const;

export type PilotErrorCode = (typeof PILOT_ERROR_CODES)[number];

/** HTTP status for each pilot error code. Frozen with the route names. */
export const PILOT_STATUS_BY_CODE: Readonly<Record<PilotErrorCode, number>> = Object.freeze({
  INVALID_INPUT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  CONTEXT_TOO_LARGE: 422,
  INTERNAL: 500,
});

/* -------------------------------------------------------------- authority */

/** Project-scoped authority. Global Product Admin is a user flag, not this. */
export const PILOT_AUTHORITIES = ["pm", "member", "viewer"] as const;
export type PilotAuthority = (typeof PILOT_AUTHORITIES)[number];

/**
 * A free-form task role such as "backend". Lowercased and trimmed by the
 * server; matching against knowledge/audience roleKeys is exact on that
 * normalised value. Empty string is not a role.
 */
export type PilotTaskRole = string;

/** Who the server resolved the caller to be. Never self-reported. */
export type PilotActorKind = "user" | "device";

/* ------------------------------------------------------------------- auth */

export interface PilotLoginRequest {
  readonly username: string;
  readonly password: string;
}

export interface PilotUser {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly isProductAdmin: boolean;
  readonly createdAt: string;
}

export interface PilotMembershipSummary {
  readonly projectId: string;
  readonly projectName: string;
  readonly organizationId: string;
  readonly organizationName: string;
  readonly authority: PilotAuthority;
  readonly taskRole: PilotTaskRole;
}

/** `POST /pilot/v1/auth/login` and `GET /pilot/v1/auth/me` both return this. */
export interface PilotSessionInfo {
  readonly user: PilotUser;
  readonly memberships: readonly PilotMembershipSummary[];
  readonly sessionExpiresAt: string;
}

export interface PilotLogoutResult {
  readonly loggedOut: true;
}

/* ---------------------------------------------------------- administration */

export interface PilotCreateUserRequest {
  readonly username: string;
  readonly password: string;
  readonly displayName: string;
  readonly isProductAdmin?: boolean;
}

export interface PilotOrganization {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
}

export interface PilotCreateOrganizationRequest {
  readonly name: string;
}

export interface PilotProject {
  readonly id: string;
  readonly organizationId: string;
  readonly organizationName: string;
  readonly name: string;
  /** Bumped by any publication that can change a context bundle. */
  readonly contextRevision: number;
  readonly createdAt: string;
}

export interface PilotCreateProjectRequest {
  readonly organizationId: string;
  readonly name: string;
}

export interface PilotMember {
  readonly memberId: string;
  readonly projectId: string;
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly authority: PilotAuthority;
  readonly taskRole: PilotTaskRole;
  readonly createdAt: string;
}

export interface PilotCreateMemberRequest {
  readonly userId: string;
  readonly authority: PilotAuthority;
  readonly taskRole: PilotTaskRole;
}

/**
 * `PATCH .../members/:memberId`. A PM may send `taskRole` only. Sending
 * `authority` as a PM is FORBIDDEN — PM cannot create PMs or Admins.
 */
export interface PilotPatchMemberRequest {
  readonly taskRole?: PilotTaskRole;
  readonly authority?: PilotAuthority;
}

/* -------------------------------------------------------------- hierarchy */

export interface PilotHierarchyMember {
  readonly memberId: string;
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly authority: PilotAuthority;
  readonly taskRole: PilotTaskRole;
  readonly deviceCount: number;
}

export interface PilotHierarchy {
  readonly organization: PilotOrganization;
  readonly project: PilotProject;
  readonly pms: readonly PilotHierarchyMember[];
  readonly members: readonly PilotHierarchyMember[];
  readonly taskRoles: readonly PilotTaskRole[];
}

/* --------------------------------------------------------------- knowledge */

export const PILOT_KNOWLEDGE_SCHEMA_VERSION = "1" as const;

export const PILOT_KNOWLEDGE_KINDS = [
  "requirement",
  "component",
  "contract",
  "task",
  "decision",
  "document",
] as const;

export type PilotKnowledgeKind = (typeof PILOT_KNOWLEDGE_KINDS)[number];

export interface PilotKnowledgeNode {
  readonly id: string;
  readonly kind: PilotKnowledgeKind;
  readonly title: string;
  readonly body: string;
  /** Empty means project-wide. Non-empty means visible to those task roles. */
  readonly roleKeys: readonly string[];
  readonly sourceRefs: readonly string[];
}

export interface PilotKnowledgeEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly type: string;
}

/** The import document. `POST .../knowledge/import` takes exactly this. */
export interface PilotKnowledgeImport {
  readonly schemaVersion: typeof PILOT_KNOWLEDGE_SCHEMA_VERSION;
  readonly title: string;
  readonly nodes: readonly PilotKnowledgeNode[];
  readonly edges: readonly PilotKnowledgeEdge[];
}

/** Bounds enforced by the server. An import breaching any bound is rejected. */
export const PILOT_KNOWLEDGE_LIMITS = Object.freeze({
  maxNodes: 500,
  maxEdges: 1500,
  maxNodeIdChars: 128,
  maxTitleChars: 200,
  maxBodyChars: 8_000,
  maxRoleKeysPerNode: 16,
  maxSourceRefsPerNode: 16,
  maxDocumentBytes: 1_048_576,
});

export interface PilotKnowledgeRevision {
  readonly revisionId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly title: string;
  readonly publishedByUserId: string;
  readonly publishedByUsername: string;
  readonly publishedByAuthority: PilotPublisherAuthority;
  readonly publishedAt: string;
  readonly nodeCount: number;
  readonly edgeCount: number;
}

/** `GET .../knowledge` — the current revision plus the visible sub-graph. */
export interface PilotKnowledgeView {
  readonly revision: PilotKnowledgeRevision | null;
  readonly contextRevision: number;
  /** Filtered to what this caller may see (project-wide + own task role). */
  readonly nodes: readonly PilotKnowledgeNode[];
  /** Only edges whose source and target are both present in `nodes`. */
  readonly edges: readonly PilotKnowledgeEdge[];
  readonly history: readonly PilotKnowledgeRevision[];
}

export interface PilotKnowledgeImportResult {
  readonly revision: PilotKnowledgeRevision;
  readonly contextRevision: number;
}

/* --------------------------------------------------------- notes and files */

export type PilotAudience =
  | { readonly kind: "project" }
  | { readonly kind: "roles"; readonly roleKeys: readonly string[] }
  /** A teammate share addressed to one team and the teams inside it (company dashboard, D7). */
  | { readonly kind: "team"; readonly teamId: string };

/** Who wrote a note: a publisher, or (company dashboard, D7) an engineer sharing with teammates. */
export type PilotNoteAuthority = PilotPublisherAuthority | "engineer";

/** Authority of the publisher AT PUBLICATION TIME. Recorded, not recomputed. */
export const PILOT_PUBLISHER_AUTHORITIES = ["admin", "pm"] as const;
export type PilotPublisherAuthority = (typeof PILOT_PUBLISHER_AUTHORITIES)[number];

export interface PilotNote {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly body: string;
  readonly audience: PilotAudience;
  readonly authorUserId: string;
  readonly authorUsername: string;
  readonly authorAuthority: PilotNoteAuthority;
  readonly createdAt: string;
}

export interface PilotCreateNoteRequest {
  readonly title: string;
  readonly body: string;
  readonly audience: PilotAudience;
}

export const PILOT_NOTE_LIMITS = Object.freeze({
  maxTitleChars: 200,
  /**
   * 7,000 since 2026-11-26 (was 8,000): with its heading, labels and the notes count line, a longer
   * note could never fit the 8,000-character render, so it would be accepted and never delivered.
   */
  maxBodyChars: 7_000,
});

/** Only these three media types are accepted in this release. */
export const PILOT_FILE_MEDIA_TYPES = ["text/plain", "text/markdown", "application/json"] as const;

export type PilotFileMediaType = (typeof PILOT_FILE_MEDIA_TYPES)[number];

export const PILOT_FILE_LIMITS = Object.freeze({
  maxBytes: 262_144,
  maxFilenameChars: 120,
  /** Characters of a shared file included in a context bundle. */
  contextExcerptChars: 1_200,
});

/** `private` = uploader and Product Admin only. Sharing is a separate call. */
export type PilotFileVisibility = "private" | "shared";

export interface PilotFile {
  readonly id: string;
  readonly projectId: string;
  readonly filename: string;
  readonly mediaType: PilotFileMediaType;
  readonly byteSize: number;
  /** Lowercase hex SHA-256 over the stored bytes. */
  readonly sha256: string;
  readonly visibility: PilotFileVisibility;
  /** Null while `visibility` is "private". */
  readonly audience: PilotAudience | null;
  readonly uploaderUserId: string;
  readonly uploaderUsername: string;
  readonly uploadedAt: string;
  readonly sharedAt: string | null;
  readonly sharedByUserId: string | null;
  readonly sharedByUsername: string | null;
  /**
   * Publishing authority of whoever SHARED the file, recorded at share time.
   * Deliberately separate from the uploader: a member may upload, and only a
   * PM or Admin can publish, so these are two different actors with two
   * different authorities and the bundle must attribute the publication to the
   * sharer.
   */
  readonly sharedByAuthority: PilotPublisherAuthority | null;
}

export interface PilotShareFileRequest {
  readonly audience: PilotAudience;
}

/* ---------------------------------------------------------------- devices */

export interface PilotCreateDevicePairingRequest {
  readonly deviceName: string;
  readonly projectId: string;
}

/**
 * Returned ONCE, to the local connector that asked for it. `pollSecret` stays
 * in the connector's private storage and is never rendered by the dashboard or
 * shown to a model.
 */
export interface PilotDevicePairingCreated {
  readonly pairingId: string;
  readonly userCode: string;
  readonly pollSecret: string;
  readonly expiresAt: string;
  readonly verificationPath: string;
}

export const PILOT_PAIRING_STATES = ["pending", "approved", "claimed", "expired"] as const;
export type PilotPairingState = (typeof PILOT_PAIRING_STATES)[number];

/**
 * Poll result for `GET /pilot/v1/device-pairings/:id`, authenticated by the
 * poll secret. `deviceCredential` is present exactly once, on the first read
 * after approval, and never again.
 */
export interface PilotDevicePairingStatus {
  readonly pairingId: string;
  readonly state: PilotPairingState;
  readonly deviceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly expiresAt: string;
  readonly deviceId: string | null;
  readonly deviceCredential: string | null;
}

/** What the approving browser user sees before deciding. */
export interface PilotDevicePairingPreview {
  readonly pairingId: string;
  readonly userCode: string;
  readonly deviceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly organizationName: string;
  readonly state: PilotPairingState;
  readonly expiresAt: string;
}

/**
 * Body for BOTH the browser preview and the browser approval. The connector's
 * pollSecret is never required, accepted or useful here: a browser user
 * approves with the short human code alone, and the secret stays in the
 * connector's private storage.
 */
export interface PilotDevicePairingCodeRequest {
  readonly userCode: string;
}

/** Kept as an alias so existing consumer code keeps compiling. */
export type PilotApproveDevicePairingRequest = PilotDevicePairingCodeRequest;

/** Result of `POST /pilot/v1/device-pairings/approve`. */
export interface PilotDevicePairingApproved {
  readonly pairingId: string;
  readonly userCode: string;
  readonly deviceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly state: PilotPairingState;
  readonly approvedAt: string;
  readonly approvedByUsername: string;
  /**
   * No credential is ever returned here. The device credential is issued to
   * the connector on its next poll, once, and only against the pollSecret.
   */
  readonly deviceCredential: null;
}

export interface PilotDevice {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly userId: string;
  readonly username: string;
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
  readonly revokedAt: string | null;
}

export interface PilotRevokeDeviceResult {
  readonly deviceId: string;
  readonly revokedAt: string;
}

/* ---------------------------------------------------------------- context */

export const PILOT_CONTEXT_ITEM_KINDS = [
  "knowledge",
  "relationship",
  "note",
  "file-excerpt",
  /** A record of the project's active approved revision (company dashboard, D8). */
  "approved",
  /** A reference document of that revision, listed by title; read with cocurrent_record. */
  "reference",
] as const;

export type PilotContextItemKind = (typeof PILOT_CONTEXT_ITEM_KINDS)[number];

/**
 * Why an item is in the bundle. Machine-readable so the inspector can show the
 * exact rule that admitted each item.
 */
export type PilotInclusionReason =
  | { readonly rule: "project_wide" }
  | { readonly rule: "role_match"; readonly roleKey: string }
  | { readonly rule: "relationship_endpoints_included" }
  | { readonly rule: "note_audience_project" }
  | { readonly rule: "note_audience_role"; readonly roleKey: string }
  /** A teammate share addressed to the reader's team, or a team above it. */
  | { readonly rule: "note_audience_team"; readonly teamId: string }
  | { readonly rule: "file_shared_project" }
  | { readonly rule: "file_shared_role"; readonly roleKey: string }
  /** An approved record with no `role:` tag. */
  | { readonly rule: "approved_project_wide" }
  /** An approved record tagged `role:<task role>`. */
  | { readonly rule: "approved_role"; readonly roleKey: string };

export interface PilotContextItem {
  readonly id: string;
  readonly kind: PilotContextItemKind;
  readonly title: string;
  /** Stable provenance, e.g. "knowledge:rev:3#node-a", "note:<id>". */
  readonly sourceRef: string;
  /**
   * Publishing authority recorded at publication time. For a file excerpt this
   * is the authority of the actor who SHARED the file, not of its uploader.
   */
  readonly authority: PilotNoteAuthority | "approver";
  readonly inclusionReason: PilotInclusionReason;
  readonly body: string;
  /** True when `body` was shortened; the marker is also inside `body`. */
  readonly truncated: boolean;
}

export interface PilotOmittedItem {
  readonly id: string;
  readonly kind: PilotContextItemKind;
  readonly title: string;
  readonly sourceRef: string;
  readonly reason: "render_budget";
  /** Authorized id for retrieval, when the item is a file. */
  readonly fileId: string | null;
}

export interface PilotContextBundle {
  readonly projectId: string;
  readonly memberId: string;
  readonly taskRole: PilotTaskRole;
  readonly contextRevision: number;
  readonly bundleHash: string;
  readonly items: readonly PilotContextItem[];
  readonly renderedContext: string;
  readonly renderedCharacters: number;
  readonly omittedOptionalItems: readonly PilotOmittedItem[];
}

/** Hard ceiling on `renderedContext`. Required knowledge is never truncated. */
export const PILOT_RENDER_LIMIT_CHARS = 8_000;

/** `GET /pilot/v1/projects/:projectId/context-preview?memberId=...` */
export interface PilotContextPreview {
  readonly bundle: PilotContextBundle;
  /** Who the preview is about, for the inspector header. */
  readonly subject: PilotHierarchyMember;
  readonly generatedAt: string;
}

/**
 * `GET /pilot/v1/context/current` for a paired device. When the caller's
 * `knownBundleHash` still matches, `unchanged` is true and `bundle` is null —
 * the receipt is enough to prove currency without resending the body.
 */
export interface PilotCurrentContextReceipt {
  readonly projectId: string;
  readonly memberId: string;
  readonly taskRole: PilotTaskRole;
  readonly contextRevision: number;
  readonly bundleHash: string;
  readonly renderedCharacters: number;
  readonly itemCount: number;
}

export interface PilotCurrentContext {
  readonly unchanged: boolean;
  readonly receipt: PilotCurrentContextReceipt;
  readonly bundle: PilotContextBundle | null;
}

/* --------------------------------------------------------- session activity */

/**
 * Observed lifecycle of a local coding session on a paired device.
 *
 * Every session is bound server-side to the authenticated device, and through
 * it to one user, one membership and one project. A client NEVER supplies a
 * userId, memberId, projectId or role: those are resolved from the device
 * credential on every write, so one member cannot post activity as another.
 *
 * These records carry NO prompt, transcript, assistant response, file content
 * or secret, and there is no free-text field in which one could be smuggled:
 * the server rejects any property not listed on PilotSessionEventRequest.
 */

export const PILOT_SESSION_EVENTS = [
  "session.started",
  "context.prepared",
  "session.active",
  "session.ended",
] as const;

export type PilotSessionEvent = (typeof PILOT_SESSION_EVENTS)[number];

/**
 * `POST /pilot/v1/sessions/events`, authenticated by a device credential.
 *
 * `sessionKey` is opaque and generated by the connector; it is unique per
 * device, so two devices may reuse a key without colliding.
 *
 * `observedAt` is the CLIENT's clock and is untrusted — it is recorded for
 * display beside, never instead of, the server receipt time.
 *
 * `bundleHash` is required on `context.prepared` and rejected on every other
 * event. It names a bundle the SERVER issued to this device, and the server
 * reads the prepared task role and revision out of its own delivery record for
 * that hash — the connector does not report a role and could not spoof one. An
 * unrecognised hash is INVALID_INPUT.
 *
 * `context.prepared` means the connector reports it PREPARED and injected that
 * bundle. It is not evidence that Claude read, understood or followed it.
 */
export interface PilotSessionEventRequest {
  readonly sessionKey: string;
  readonly event: PilotSessionEvent;
  readonly observedAt?: string;
  /** Required on `context.prepared`, rejected otherwise. */
  readonly bundleHash?: string;
  /** Optional echo; must equal the server's record for `bundleHash` if sent. */
  readonly contextRevision?: number;
  /** Short client label such as "claude-code". Bounded, no free text. */
  readonly client?: string;
}

export const PILOT_SESSION_LIMITS = Object.freeze({
  maxSessionKeyChars: 128,
  maxClientChars: 64,
  /** Events accepted per device per minute before RATE_LIMITED. */
  maxEventsPerDevicePerMinute: 60,
  /** Last receipt newer than this reads as "recent". */
  recentWithinSeconds: 30,
  /** Last receipt newer than this reads as "earlier". */
  earlierWithinSeconds: 300,
});

export interface PilotSessionEventAccepted {
  readonly sessionKey: string;
  readonly event: PilotSessionEvent;
  /** Authoritative server clock. The only timestamp that is evidence. */
  readonly receivedAt: string;
}

/**
 * RECENT ACTIVITY only — a statement about when the server last received an
 * event, and nothing else.
 *
 * This is not a process state. `recent` does not mean a Claude process is
 * online, `earlier` does not mean it is idle, and `none` does not mean it
 * exited: a paused laptop, a dropped tunnel and a closed session are
 * indistinguishable from the server's side. Only an explicit `session.ended`
 * event produces `ended`.
 */
export const PILOT_SESSION_RECENCY = ["recent", "earlier", "none", "ended"] as const;
export type PilotSessionRecency = (typeof PILOT_SESSION_RECENCY)[number];

/**
 * One observed session, as the dashboard reads it.
 *
 * Three separate facts are deliberately kept apart and never collapsed:
 *
 *   currentTaskRole / currentContextRevision / currentBundleHash
 *       what the member's authorized context IS right now;
 *   preparedTaskRole / preparedContextRevision / preparedBundleHash
 *       what the server actually issued for this session, taken from its own
 *       delivery record and FROZEN at that moment. A later role change never
 *       rewrites it: the whole point is to show what was prepared, not what
 *       would be prepared now;
 *   contextStale
 *       whether those two differ. A role change alone makes a session stale
 *       without the project's contextRevision moving, which is why the hash is
 *       compared and not the revision number.
 */
export interface PilotSessionActivity {
  readonly sessionKey: string;
  readonly projectId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly memberId: string;
  readonly userId: string;
  readonly username: string;
  readonly client: string | null;

  /** Freshness of the last received event. Never a process state. */
  readonly recentActivity: PilotSessionRecency;
  readonly lastEvent: PilotSessionEvent;
  /** Server receipt of the most recent event. Authoritative. */
  readonly lastEventReceivedAt: string;
  /** Most recent client-reported time, or null. Untrusted, display only. */
  readonly lastObservedAt: string | null;
  readonly startedAt: string;
  /** Set only by an explicit session.ended event. */
  readonly endedAt: string | null;

  readonly currentTaskRole: PilotTaskRole;
  readonly currentContextRevision: number;
  readonly currentBundleHash: string;

  /**
   * The role the prepared bundle was built for, from the server's delivery
   * record. Never replaced by the member's current role.
   */
  readonly preparedTaskRole: PilotTaskRole | null;
  readonly preparedContextRevision: number | null;
  readonly preparedBundleHash: string | null;
  readonly preparedAt: string | null;

  /**
   * True when the prepared bundle hash differs from the member's current one.
   * Null when this session has never reported a preparation.
   */
  readonly contextStale: boolean | null;
}

/** `GET /pilot/v1/projects/:projectId/sessions` */
export interface PilotSessionActivityPage {
  readonly sessions: readonly PilotSessionActivity[];
  /** Project revision at read time, so the dashboard can label the whole page. */
  readonly contextRevision: number;
  readonly serverTime: string;
}

/* ----------------------------------------------------------------- audit */

export const PILOT_ACTIVITY_ACTIONS = [
  "user.created",
  "organization.created",
  "project.created",
  "member.added",
  "member.role_changed",
  "member.authority_changed",
  "knowledge.imported",
  "note.published",
  "file.uploaded",
  "file.shared",
  "file.downloaded",
  "device.pairing_requested",
  "device.pairing_approved",
  "device.credential_issued",
  "device.revoked",
  "context.delivered",
  "context.inspected",
  "session.started",
  "session.context_prepared",
  "session.ended",
  "proposal.submitted",
  "proposal.reviewed",
  "proposal.published",
] as const;

export type PilotActivityAction = (typeof PILOT_ACTIVITY_ACTIONS)[number];

export interface PilotActivityEvent {
  readonly id: string;
  readonly projectId: string;
  readonly action: PilotActivityAction;
  readonly actorKind: PilotActorKind;
  readonly actorId: string;
  readonly actorLabel: string;
  readonly subjectRef: string;
  /** Small metadata only. Never a document body, credential or filesystem path. */
  readonly detail: Readonly<Record<string, string | number | boolean>>;
  readonly createdAt: string;
}

export interface PilotActivityPage {
  readonly events: readonly PilotActivityEvent[];
  readonly nextBefore: string | null;
}

/* -------------------------------------------------------------- transport */

/** Cookie carrying the opaque browser session. */
export const PILOT_SESSION_COOKIE = "cocurrent_pilot_session";

/** Header carrying a device credential: `Authorization: Bearer <credential>`. */
export const PILOT_DEVICE_AUTH_SCHEME = "Bearer";

/** Header carrying the pairing poll secret on the poll request. */
export const PILOT_POLL_SECRET_HEADER = "x-cocurrent-pairing-secret";

/** Header carrying the filename on a raw-bytes file upload. */
export const PILOT_FILENAME_HEADER = "x-cocurrent-filename";

/* ------------------------------------------------- device identity/status */

/**
 * `GET /pilot/v1/device/me` — device credential ONLY.
 *
 * Safe identity for a connector's status line. Everything here is re-resolved
 * from the database on the request: a revoked device, a removed membership or a
 * changed task role is reflected immediately, and none of it is client-supplied.
 *
 * Deliberately excludes anything a status line does not need: no other
 * project, no member list, no credential, no filesystem path.
 */
export interface PilotDeviceIdentity {
  readonly device: {
    readonly id: string;
    readonly name: string;
    readonly createdAt: string;
    readonly lastSeenAt: string | null;
  };
  readonly user: { readonly id: string; readonly username: string; readonly displayName: string };
  readonly organization: { readonly id: string; readonly name: string };
  readonly project: { readonly id: string; readonly name: string };
  readonly authority: PilotAuthority;
  readonly taskRole: PilotTaskRole;
  /** The project's context revision at read time. */
  readonly contextRevision: number;
  /**
   * The most recent observed session for THIS device, or null. Same honest
   * semantics as §8bis: `recentActivity` is freshness of received events, never
   * a claim about a running process.
   */
  readonly latestSession: PilotSessionActivity | null;
}

/* ------------------------------------------------------ mutation receipts */

/**
 * Every publishing mutation returns its own committed result, including the
 * resulting `contextRevision`. A client must never have to infer the revision
 * from a later context fetch, which can race another publisher.
 */
export interface PilotNoteResult {
  readonly note: PilotNote;
  /** The project's contextRevision AFTER this committed mutation. */
  readonly contextRevision: number;
  readonly actor: PilotPublicationActor;
  /** Null while every PM note reaches every member's sessions. Absent from older servers. */
  readonly sessionNotes?: PilotSessionNotes | null;
}

/**
 * When PM notes no longer all fit a member's context, the newest that fit are delivered and the
 * rest are left out for space. This is the session that receives the fewest.
 */
export interface PilotSessionNotes {
  /** PM notes that member's sessions receive. */
  readonly delivered: number;
  /** PM notes addressed to that member. */
  readonly total: number;
}

export interface PilotFileShareResult {
  readonly file: PilotFile;
  readonly audience: PilotAudience;
  readonly contextRevision: number;
  readonly actor: PilotPublicationActor;
}

export interface PilotFileUploadResult {
  readonly file: PilotFile;
  /**
   * Unchanged by a private upload — a private file is in nobody's bundle, so
   * nothing about any context can have moved. Returned anyway so a client never
   * has to guess whether it moved.
   */
  readonly contextRevision: number;
}

/** Who performed a publication, with the authority recorded on it. */
export interface PilotPublicationActor {
  readonly userId: string;
  readonly username: string;
  readonly authority: PilotPublisherAuthority;
}

/* -------------------------------------------- knowledge replacement */

/**
 * `POST /pilot/v1/projects/:projectId/knowledge/import`.
 *
 * An import REPLACES the project's current knowledge document in full. It is
 * not a node merge: nodes absent from the new document are absent from the new
 * current revision. Earlier revisions remain immutable and readable.
 *
 * `expectedKnowledgeRevision` is the revision the publisher believes is
 * current, checked atomically inside the same transaction that writes the new
 * one. Use `0` when the project has never had a knowledge document. A mismatch
 * is CONFLICT and nothing is written.
 */
export interface PilotKnowledgeImportRequest {
  readonly expectedKnowledgeRevision: number;
  readonly document: PilotKnowledgeImport;
}

/** Result of the side-effect-free validation route. Writes nothing, ever. */
export interface PilotKnowledgeValidationResult {
  readonly valid: boolean;
  readonly problems: readonly string[];
  readonly nodeCount: number;
  readonly edgeCount: number;
  /** Present only when the document is valid. Never applied by this route. */
  readonly impact: PilotKnowledgeImpact | null;
  readonly currentKnowledgeRevision: number;
  readonly contextRevision: number;
}

/**
 * What a replacement would do, computed against the CURRENT full document.
 * Lets a publisher see removals before committing to them.
 */
export interface PilotKnowledgeImpact {
  readonly addedNodeIds: readonly string[];
  readonly removedNodeIds: readonly string[];
  readonly changedNodeIds: readonly string[];
  readonly addedEdgeIds: readonly string[];
  readonly removedEdgeIds: readonly string[];
  /** Task roles whose visible node count changes, with before/after counts. */
  readonly roleImpact: readonly {
    readonly roleKey: PilotTaskRole;
    readonly before: number;
    readonly after: number;
  }[];
}

/**
 * `GET /pilot/v1/projects/:projectId/knowledge/full` — PM/Admin only.
 *
 * The UNFILTERED current document, so a replacement is authored against the
 * whole graph. This exists precisely so nobody constructs a whole-project
 * replacement out of the role-filtered view returned by `GET .../knowledge`,
 * which would silently delete every node the author could not see. It is an
 * explicit, project-scoped management read.
 */
export interface PilotKnowledgeFull {
  readonly revision: PilotKnowledgeRevision | null;
  readonly knowledgeRevision: number;
  readonly contextRevision: number;
  readonly document: PilotKnowledgeImport | null;
}

/* -------------------------------------------------------------- proposals */

/**
 * The smallest real proposal workflow: any current member may propose a
 * change; a PM or Admin reviews it in the browser; an accepted proposal is
 * published as a DECISION NOTE.
 *
 * Publishing a proposal never rewrites the knowledge graph. Changing the graph
 * is the explicit import workflow above, and the published note says so.
 */
export const PILOT_PROPOSAL_STATES = ["pending", "accepted", "rejected", "published"] as const;
export type PilotProposalState = (typeof PILOT_PROPOSAL_STATES)[number];

export const PILOT_PROPOSAL_LIMITS = Object.freeze({
  maxTitleChars: 200,
  maxRequestedChangeChars: 4_000,
  maxRationaleChars: 4_000,
  maxExpectedImpactChars: 2_000,
  maxAffectedSourceRefs: 32,
  maxSourceRefChars: 200,
  maxUnresolvedQuestions: 16,
  maxUnresolvedQuestionChars: 500,
  maxReviewReasonChars: 2_000,
});

/**
 * `POST /pilot/v1/projects/:projectId/proposals`.
 *
 * Accepted from a browser session OR a device credential — a member may
 * propose from either. Identity, timestamps and the `pending` state are
 * generated by the server. There is no `state`, `author` or `approved` field:
 * a client-supplied approval is not accepted anywhere in this API.
 */
export interface PilotCreateProposalRequest {
  readonly title: string;
  readonly requestedChange: string;
  readonly rationale: string;
  readonly affectedSourceRefs?: readonly string[];
  readonly expectedImpact?: string;
  readonly unresolvedQuestions?: readonly string[];
}

/**
 * One recorded review. Appended, never rewritten, so a refreshed review adds a
 * row rather than replacing what the previous reviewer saw.
 */
export interface PilotProposalReview {
  readonly id: string;
  readonly reviewerUserId: string;
  readonly reviewerUsername: string;
  readonly reviewerAuthority: PilotPublisherAuthority;
  readonly decision: "accept" | "reject";
  readonly reason: string | null;
  readonly reviewedAgainstContextRevision: number;
  readonly reviewedAgainstKnowledgeRevision: number | null;
  readonly createdAt: string;
}

export interface PilotProposal {
  readonly id: string;
  readonly projectId: string;
  readonly state: PilotProposalState;
  readonly title: string;
  readonly requestedChange: string;
  readonly rationale: string;
  readonly affectedSourceRefs: readonly string[];
  readonly expectedImpact: string | null;
  readonly unresolvedQuestions: readonly string[];

  readonly authorUserId: string;
  readonly authorUsername: string;
  readonly authorMemberId: string;
  /** Author's task role when they submitted. Frozen, like a prepared role. */
  readonly authorTaskRole: PilotTaskRole;
  readonly submittedVia: PilotActorKind;
  readonly createdAt: string;

  /** Project state the proposal was WRITTEN against. Never overwritten. */
  readonly baseContextRevision: number;
  readonly baseKnowledgeRevision: number | null;

  /** These mirror the LATEST review; `reviews` holds the full history. */
  readonly reviewerUserId: string | null;
  readonly reviewerUsername: string | null;
  readonly reviewedAt: string | null;
  /** Project state the reviewer actually looked at. Distinct from the base. */
  readonly reviewedAgainstContextRevision: number | null;
  readonly reviewedAgainstKnowledgeRevision: number | null;
  /** Required on a rejection. */
  readonly reviewReason: string | null;
  /** Oldest first. A refreshed review appends; nothing is ever overwritten. */
  readonly reviews: readonly PilotProposalReview[];

  readonly publishedAt: string | null;
  readonly publishedNoteId: string | null;
  readonly publishedContextRevision: number | null;
}

/**
 * `POST /pilot/v1/projects/:projectId/proposals/:proposalId/review`.
 * Browser session only, PM/Admin, with the §3.1 Origin check. A device
 * credential is refused here: the human review transition is a browser act.
 *
 * Accepted on a `pending` proposal, and on an `accepted` one whose project has
 * moved on — that second case is the REFRESHED review, and it is the only way
 * to unblock publication after intervening knowledge landed. Publication never
 * refreshes a review by itself. `published` and `rejected` are terminal and a
 * review on either is CONFLICT.
 */
export interface PilotReviewProposalRequest {
  readonly decision: "accept" | "reject";
  /** Required when rejecting; optional and recorded when accepting. */
  readonly reason?: string;
  /** The project state the reviewer actually read. Checked, not trusted. */
  readonly reviewedAgainstContextRevision: number;
}

/**
 * `POST /pilot/v1/projects/:projectId/proposals/:proposalId/publish`.
 * Browser session only, PM/Admin. Publishes the accepted decision as a note in
 * ONE transaction with the state change, so a failed publication can never
 * leave a proposal marked published.
 *
 * `expectedContextRevision` must equal the project's current revision AND the
 * revision the proposal was reviewed against. If the project moved since the
 * review, this is CONFLICT and a refreshed review is required — intervening
 * knowledge is never silently overwritten.
 */
export interface PilotPublishProposalRequest {
  readonly note: PilotCreateNoteRequest;
  readonly expectedContextRevision: number;
}

export interface PilotProposalResult {
  readonly proposal: PilotProposal;
  /** Present only on publish. */
  readonly note: PilotNote | null;
  readonly contextRevision: number;
  /** On publish: null while every PM note reaches every session. Absent from older servers. */
  readonly sessionNotes?: PilotSessionNotes | null;
}

/* ------------------------------------------------------------- device names */

export const PILOT_DEVICE_NAME_CHARS = 120;

/**
 * A device name is typed by whoever asks to be paired and read by the person deciding whether to
 * approve it, so it may hold nothing that hides or reorders text: no control character, line or
 * paragraph separator or lone surrogate, and no invisible character (Unicode's default-ignorable
 * ones, unassigned included, and the few other format characters that draw nothing) except where
 * it changes what is drawn:
 *
 * - U+200C or U+200D between two letters of a joined script (Arabic, Syriac, N'Ko, Adlam, Rohingya);
 * - U+200D after a virama, or before one; U+200C after a virama with a letter following (Indic);
 * - U+200D between two pictographs (joined emoji);
 * - a variation selector after a character it restyles;
 * - tag characters spelling the flags of England, Scotland and Wales.
 */
// ponytail: judged by the neighbours' kind, not by font tables, so a joiner or selector a font
// ignores between two such characters still passes. Name the pairs if look-alikes ever matter.
const JOINED = /(?=[\p{L}\p{M}])[\p{scx=Arab}\p{scx=Syrc}\p{scx=Nkoo}\p{scx=Adlm}\p{scx=Rohg}]/u
  .source;
const VIRAMA = /[\u094d\u09cd\u0a4d\u0acd\u0b4d\u0bcd\u0c4d\u0ccd\u0d4d\u0dca\u1039\u103a\u17d2]/u
  .source;
const INDIC = /(?=[\p{L}\p{M}])[\u0900-\u0dff\u1000-\u109f\u1780-\u17ff]/u.source;
const DRAWN = [
  `(?<=${JOINED})[\\u200c\\u200d](?=${JOINED})`,
  `(?<=${VIRAMA})\\u200d`,
  `(?<=${VIRAMA})\\u200c(?=${INDIC})`,
  `(?<=${INDIC})\\u200d(?=${VIRAMA})`,
  `(?<=\\p{Extended_Pictographic}[\\p{Emoji_Modifier}\\ufe0f]?)\\u200d(?=\\p{Extended_Pictographic})`,
  `(?<=(?!\\p{Emoji_Presentation})\\p{Extended_Pictographic})\\ufe0f`,
  `(?<=\\p{Emoji_Presentation})\\ufe0e`,
  `(?<=[0-9#*])\\ufe0f(?=\\u20e3)`,
  `(?<=\\p{Unified_Ideograph})[\\ufe00-\\ufe02\\u{e0100}-\\u{e01ef}]`,
  `(?<=\\p{sc=Mongolian})[\\u180b-\\u180d\\u180f]`,
].join("|");
/** The three subdivision flags any font draws: a black flag, "gbeng"/"gbsct"/"gbwls" in tags. */
const FLAG =
  /\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}/u
    .source;
const HIDING =
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\ufff9-\ufffb\u{13430}-\u{1343f}]/u
    .source;
/** A whole flag (kept, as $1), or one character that may not be where it is. */
const UNSHOWABLE = new RegExp(`(${FLAG})|(?!${DRAWN})${HIDING}`, "gu");
/** Something a person can see: not a space, a mark on nothing, or a blank Braille cell. */
const VISIBLE = /[^\p{White_Space}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;

/**
 * What is mended rather than refused: pasted direction marks and a half-space after a letter or
 * digit that never joins the next one (both common in typed text, both invisible) are dropped,
 * and a run of spaces of any width is one ordinary space, so a name cannot wrap into what looks
 * like another row. Apply before deviceNameProblem.
 */
export function tidyDeviceName(name: string): string {
  return name
    .replace(/[\u061c\u200e\u200f]/g, "")
    .replace(
      /(?<=[\u0621-\u0625\u0627\u0629\u062f-\u0632\u0648\u0660-\u0669\u0688\u0691\u0698\u06d2\u06f0-\u06f9])\u200c+/g,
      "",
    )
    .replace(/[\p{Zs}\u2800]+/gu, " ");
}

/** Why `name` can't be a device name, or null. */
export function deviceNameProblem(name: string): string | null {
  if (name.replace(UNSHOWABLE, "$1") !== name)
    return "deviceName holds a control or invisible formatting character; use plain text";
  return VISIBLE.test(name) ? null : "deviceName has no visible character";
}

/** A name built from a user and folder name, made acceptable: what can't be shown is dropped. */
export function cleanDeviceName(name: string): string {
  const cleaned = tidyDeviceName(name).replace(UNSHOWABLE, "$1").trim();
  // Cut by code point, so no character is halved.
  let short = "";
  for (const c of cleaned) {
    if (short.length + c.length > PILOT_DEVICE_NAME_CHARS) break;
    short += c;
  }
  // The cut can leave a joiner at the end, or half a flag.
  short = short.replace(UNSHOWABLE, "$1").trim();
  return VISIBLE.test(short) ? short : "device";
}
