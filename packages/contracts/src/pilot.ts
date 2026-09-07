/**
 * Frozen wire contract for the pilot demo platform (`/pilot/v1`).
 *
 * This file is the single source of truth shared by apps/server, apps/web and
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
export const PILOT_AUTHORITIES = ["pm", "member"] as const;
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
  | { readonly kind: "roles"; readonly roleKeys: readonly string[] };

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
  readonly authorAuthority: PilotPublisherAuthority;
  readonly createdAt: string;
}

export interface PilotCreateNoteRequest {
  readonly title: string;
  readonly body: string;
  readonly audience: PilotAudience;
}

export const PILOT_NOTE_LIMITS = Object.freeze({
  maxTitleChars: 200,
  maxBodyChars: 8_000,
});

/** Only these three media types are accepted in this release. */
export const PILOT_FILE_MEDIA_TYPES = [
  "text/plain",
  "text/markdown",
  "application/json",
] as const;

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
  | { readonly rule: "file_shared_project" }
  | { readonly rule: "file_shared_role"; readonly roleKey: string };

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
  readonly authority: PilotPublisherAuthority;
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
