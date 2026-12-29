/** Response shapes of the company routes (apps/server/src/company/routes.ts). */

export type ProjectRole = "pm" | "engineer" | "viewer";

export interface Person {
  readonly id: string;
  readonly name: string;
}

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  /** null: a company admin who manages the project but is not a member of it. */
  readonly role: ProjectRole | null;
  readonly isApprover: boolean;
}

export interface Company {
  readonly id: string;
  readonly name: string;
  readonly role: "admin" | "member";
  readonly projects: readonly ProjectSummary[];
}

export interface Me {
  readonly user: { readonly id: string; readonly username: string; readonly displayName: string };
  readonly isOperator: boolean;
  readonly companies: readonly Company[];
}

export interface CollectionCount {
  readonly key: string;
  readonly title: string;
  readonly count: number;
}

export interface Overview {
  readonly project: { readonly id: string; readonly name: string; readonly company: Person };
  readonly role: ProjectRole;
  readonly companyRole: "admin" | "member" | null;
  readonly isApprover: boolean;
  readonly approver: Person | null;
  readonly activeRevision: {
    readonly revision: number;
    readonly approvedBy: Person | null;
    readonly approvedAt: string;
  } | null;
  readonly collections: readonly CollectionCount[];
  readonly attention: {
    readonly awaitingMyDecision: number;
    readonly pendingReviews: number;
    /** null: the caller does not manage membership. */
    readonly accessRequests: number | null;
    readonly unreadThreads: number;
  };
  readonly health: {
    readonly summary: "no_rooms" | "all_passing" | "needs_attention";
    /** More rooms are open than are listed, so the list says nothing about the rest. */
    readonly more?: boolean;
    readonly rooms: readonly {
      readonly id: string;
      readonly title: string;
      readonly verification: VerificationState;
    }[];
  };
  readonly activity: readonly {
    readonly action: string;
    readonly actor: string;
    readonly subject: { readonly ref: string; readonly title: string | null };
    readonly at: string;
  }[];
}

export interface RecordSummary {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: readonly string[];
}

export interface CollectionList {
  readonly collection: { readonly key: string; readonly title: string };
  readonly revision: number | null;
  readonly records: readonly RecordSummary[];
}

export interface Relation {
  readonly type: string;
  readonly direction: "in" | "out";
  readonly id: string;
  readonly title: string;
  readonly collection: string | null;
}

export interface HistoryEntry {
  readonly revision: number;
  readonly approvedBy: Person | null;
  readonly approvedAt: string;
  readonly present: boolean;
  readonly changed: boolean;
}

export interface RecordView {
  readonly revision: number;
  readonly approvedBy: Person | null;
  readonly approvedAt: string;
  readonly record: RecordSummary & {
    readonly collection: string;
    readonly description?: string;
    readonly priority?: string;
    readonly paths?: readonly string[];
    readonly sourceRefs?: readonly string[];
    readonly verification?: unknown;
    readonly details?: Record<string, unknown>;
    readonly path?: string;
    readonly sha256?: string;
  };
  readonly content?: string | null;
  readonly relations: readonly Relation[];
  readonly history: readonly HistoryEntry[];
}

export interface SearchHit {
  readonly type: "record" | "document" | "thread";
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly collection: string;
}

/* ----------------------------------------------------------------- slice 2 */

export interface GraphNode {
  id: string;
  kind: string;
  title: string;
  description: string;
  sourceRefs: string[];
  paths: string[];
  tags: string[];
  priority: "must" | "should" | "could";
  verification: "automated" | "manual" | "not_applicable";
  details: { contractText: string; checkProfileId: string; acceptanceText: string };
}

export interface GraphEdge {
  from: string;
  type: string;
  to: string;
  rationale: string;
  sourceRefs: string[];
}

export interface Graph {
  readonly baseRevision: number;
  readonly sources: readonly { id: string; path: string; sha256: string }[];
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly retiredIds: readonly string[];
}

export interface Diagnostic {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly ids?: readonly string[];
}

export interface DraftSummary {
  readonly id: string;
  readonly title: string;
  readonly state: "open" | "proposed";
  readonly baseRevision: number;
  readonly author: Person;
  readonly proposalId: string | null;
  /** One more on every write; a save sends the version it started from (DRAFT_CHANGED). */
  readonly version: number;
  readonly updatedAt: string;
}

export interface DraftView {
  readonly draft: DraftSummary;
  readonly graph: Graph;
  readonly diff: {
    readonly addedIds: string[];
    readonly changedIds: string[];
    readonly retiredIds: string[];
  };
  readonly diagnostics: readonly Diagnostic[];
  readonly approvable: boolean;
  readonly stale: boolean;
  readonly canEdit: boolean;
}

export interface ProposalSummary {
  readonly id: string;
  readonly title: string | null;
  readonly state: "pending" | "approved" | "rejected";
  readonly baseRevision: number;
  readonly stale: boolean;
  readonly submittedBy: Person | null;
  readonly submittedVia: "user" | "device";
  readonly submittedAt: string;
  readonly approvedRevision: number | null;
  readonly rejection: {
    readonly by: Person | null;
    readonly at: string;
    readonly reason: string;
  } | null;
}

export interface Change {
  readonly id: string;
  readonly change: "added" | "changed" | "retired";
  readonly kind: string | null;
  readonly title: string;
  readonly collection: string | null;
  readonly before: GraphNode | null;
  readonly after: GraphNode | null;
}

export interface ReviewView {
  readonly proposal: ProposalSummary & {
    readonly currentRevision: number;
    readonly approvable: boolean;
    readonly proposalDigest: string;
  };
  readonly diff: {
    readonly addedIds: string[];
    readonly changedIds: string[];
    readonly retiredIds: string[];
    readonly affectedTaskIds: string[];
  };
  readonly changes: readonly Change[];
  readonly sessions: readonly {
    readonly roomId: string;
    readonly roomTitle: string;
    readonly person: Person;
    readonly device: string;
    readonly taskIds: readonly string[];
  }[];
  readonly diagnostics: readonly Diagnostic[];
  readonly approver: Person | null;
  readonly canDecide: boolean;
}

/* ------------------------------------------------ slice 4: people, settings, operator */

export interface PersonRef extends Person {
  readonly username: string;
}

/** Stored project authority: "member" is the engineer role. */
export type Authority = "pm" | "member" | "viewer";

export interface ProjectMember {
  readonly memberId: string;
  readonly userId: string;
  readonly username: string;
  readonly displayName: string;
  readonly authority: Authority;
  readonly taskRole: string;
  readonly createdAt: string;
}

/** GET /devices (`PilotDevice`, packages/contracts/src/pilot.ts). */
export interface Device {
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

export interface ApproverView {
  readonly approver: Person | null;
  readonly history: readonly {
    readonly approver: Person | null;
    readonly previous: Person | null;
    readonly by: Person | null;
    readonly reason: string;
    readonly at: string;
  }[];
}

export interface AccessRequest {
  readonly id: string;
  readonly role: ProjectRole;
  readonly message: string | null;
  readonly at: string;
  readonly user: PersonRef;
}

export interface CompanyMember {
  readonly user: PersonRef;
  readonly role: "admin" | "member";
  readonly since: string;
  readonly projects: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: ProjectRole;
  }[];
}

export interface CompanyProject {
  readonly id: string;
  readonly name: string;
  readonly member: boolean;
  readonly requested: boolean;
}

export interface Team {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly position: number;
  readonly managers: readonly PersonRef[];
  readonly members: readonly PersonRef[];
}

export interface TeamTree {
  readonly canEditAll: boolean;
  readonly editableTeamIds: readonly string[];
  readonly teams: readonly Team[];
  readonly unassigned: readonly PersonRef[];
}

export type ContributorRole = "pm" | "engineer";

export interface ProjectSettings {
  readonly rooms: {
    readonly create: readonly ContributorRole[];
    readonly close: readonly ContributorRole[];
    readonly join: readonly ContributorRole[];
    readonly sessionsMayCreate: boolean;
  };
  readonly sharing: {
    readonly roles: readonly ContributorRole[];
    readonly deliverToSessions: boolean;
  };
}

export interface SettingsView<T> {
  readonly revision: number;
  readonly stored: Record<string, unknown>;
  readonly effective: T;
  readonly canEdit: boolean;
  readonly updatedAt: string | null;
}

export interface SettingsChange {
  readonly before: unknown;
  readonly after: unknown;
  readonly by: Person | null;
  readonly at: string;
}

export interface OperatorCompany {
  readonly id: string;
  readonly name: string;
  readonly members: number;
  readonly projects: number;
  readonly devices: number;
  readonly lastActivityAt: string | null;
  readonly storageBytes: number;
  readonly storageLimitBytes: number;
  readonly admins: readonly PersonRef[];
}

export interface OperatorUser {
  readonly id: string;
  readonly username: string;
  readonly name: string;
  readonly operator: boolean;
  readonly disabled: boolean;
  readonly companies: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: "admin" | "member";
  }[];
}

export interface OperatorAction {
  readonly id: string;
  readonly action: string;
  readonly actor: Person | null;
  readonly target: Person | null;
  readonly at: string;
  /** Company and team changes only. */
  readonly team?: string | null;
  readonly previousTeam?: string | null;
  readonly oldRole?: string | null;
  readonly newRole?: string | null;
}

/* ------------------------------------------------------------ slice 5: threads */

export interface ThreadSubject {
  readonly kind: "record" | "draft" | "proposal" | "room";
  readonly id: string;
  /** null: the subject is no longer there. */
  readonly title: string | null;
}

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly subject: ThreadSubject | null;
  readonly createdBy: Person | null;
  readonly lastMessageAt: string;
  readonly lastAuthor: Person | null;
  readonly messages: number;
  readonly unread: boolean;
}

export interface ThreadView {
  readonly thread: {
    readonly id: string;
    readonly title: string;
    readonly subject: ThreadSubject | null;
    readonly createdBy: Person | null;
    readonly createdAt: string;
  };
  readonly messages: readonly {
    readonly id: string;
    readonly author: Person | null;
    readonly body: string;
    readonly at: string;
  }[];
  readonly canReply: boolean;
}

/* ------------------------------------------------------ slice 5: teammate shares */

export interface Share {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly author: Person | null;
  readonly authority: "admin" | "pm" | "engineer";
  readonly audience:
    | { readonly kind: "project" }
    | { readonly kind: "roles"; readonly roleKeys: readonly string[] }
    | {
        readonly kind: "team";
        readonly team: { readonly id: string; readonly name: string | null };
      };
  readonly createdAt: string;
}

export interface ShareList {
  readonly shares: readonly Share[];
  readonly canShare: boolean;
  readonly deliverToSessions: boolean;
  /** PMs only: a PM retires notes (they stop reaching sessions). */
  readonly canRetire?: boolean;
  /** PMs only: null while every PM note reaches every member's sessions. */
  readonly sessionNotes?: { readonly delivered: number; readonly total: number } | null;
}

/* ------------------------------------------------------------------ slice 5: rooms */

export interface RoomSummary {
  readonly id: string;
  readonly roomId: string;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly specRevision: number;
  readonly createdAt: string;
  readonly working: number;
  readonly participants: number;
}

export type VerificationState =
  | "setup_required"
  | "awaiting_participants"
  | "pending"
  | "stale"
  | "incomplete"
  | "complete_passed"
  | "complete_failed";

export interface CheckReport {
  readonly reason?: string;
  /** A conflict: the files that clash and whose saved work touches each. */
  readonly files: readonly { readonly path: string; readonly who: readonly string[] }[];
  readonly moreFiles: number;
  /** Saved files the check did not look at, so it covers nothing of them. */
  readonly leftOut?: readonly { readonly path: string; readonly who: readonly string[] }[];
  readonly moreLeftOut?: number;
  /** Saved files the check used its own version of: a protected one, or its build's. A pass can have these. */
  readonly replaced?: readonly { readonly path: string; readonly who: readonly string[] }[];
  readonly moreReplaced?: number;
  /** What the check printed: text of the project's own code. */
  readonly output: string | null;
  readonly outputExpired: boolean;
}

export interface RoomView {
  readonly checks?: RoomChecksView;
  readonly room: {
    readonly id: string;
    readonly roomId: string;
    readonly title: string;
    readonly state: "open" | "closed";
    readonly specRevision: number;
    readonly pinned: boolean;
    readonly createdAt: string;
  };
  readonly participants: readonly {
    readonly participantId: string;
    readonly user: Person | null;
    readonly taskRole: string;
    readonly state: "active" | "paused" | "finished" | "left";
    /** Removed from the project or disabled: their session can no longer act. */
    readonly removed: boolean;
    readonly presence: "observed" | "stale" | "absent";
    readonly lastHeartbeatAt: string | null;
    /** The companion's latest capture did not reach the server: a reason code, never a path. */
    readonly captureBlocked: string | null;
    readonly claims: readonly {
      readonly kind: string;
      readonly mode: string;
      readonly value: string;
    }[];
    readonly requested: { readonly conflicts: readonly unknown[]; readonly at: string } | null;
    readonly contribution: string;
  }[];
  readonly plan: readonly {
    readonly stepId: string;
    readonly owner: string;
    readonly title: string;
    readonly state: "todo" | "doing" | "blocked" | "done";
  }[];
  readonly handoffs: readonly {
    readonly id: string;
    readonly from: Person | null;
    readonly to: { readonly taskRole?: string | null; readonly participant?: boolean };
    readonly paths: readonly string[];
    readonly summary: string;
    readonly state: string;
    readonly at: string;
  }[];
  readonly verification: {
    readonly state: VerificationState;
    readonly reasons: readonly { readonly code: string; readonly detail: string }[];
    readonly candidate: { readonly status: string; readonly excluded: number } | null;
    readonly check: { readonly state: "waiting" | "running"; readonly since: string } | null;
    readonly lastCheck: {
      readonly status: string;
      readonly at: string;
      readonly current: boolean;
      readonly covers: readonly string[];
      /** Who is known to have saved since. */
      readonly newer: readonly string[];
      /** Why it did not pass; absent for a pass and for a viewer. */
      readonly report?: CheckReport;
    } | null;
    readonly findings: number;
    readonly coverage: readonly string[];
  };
  readonly canClose: boolean;
  /** A PM may release a participant whose companion is absent (HD-C). */
  readonly canRelease: boolean;
}

export type CheckState = "unreachable" | "not_configured" | "not_approved" | "approved" | "changed";

export interface CheckFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number | null;
  readonly text: string | null;
  readonly note:
    "mismatch" | "missing" | "unreadable" | "credential" | "too_large" | "binary" | null;
}

export interface CheckView {
  readonly state: CheckState;
  readonly approver: string | null;
  /** The reader is the project's approver. */
  readonly youApprove: boolean;
  readonly canApprove: boolean;
  /** Something the person who runs the server has to put right that stops nothing, or null. */
  readonly note: string | null;
  /** The newest approval of this project's check: the configured one, or what it was before. */
  readonly approval: { readonly by: string | null; readonly at: string } | null;
  readonly check: {
    readonly digest: string;
    readonly profileId: string;
    readonly image: string;
    readonly baselineRef: string;
    readonly commands: readonly {
      readonly checkId: string;
      readonly command: string;
      readonly covers: readonly {
        readonly id: string;
        readonly title: string | null;
        readonly requirements: readonly string[];
      }[];
    }[];
    readonly limits: Readonly<Record<string, number | string>>;
    readonly files: readonly CheckFile[];
    readonly problems: readonly string[];
    /** Why a run is waiting on the server, or null. */
    readonly waiting: string | null;
  } | null;
}

export interface BranchCommit {
  readonly commit: string;
  readonly subject: string;
  readonly at: string | null;
}

export interface RoomChecksView {
  readonly state: CheckState;
  readonly approver: string | null;
  readonly canPin: boolean;
  readonly pinned: {
    readonly baseCommit: string;
    readonly subject: string | null;
    readonly committedAt: string | null;
    readonly check: {
      readonly digest: string;
      readonly commands: readonly string[];
      readonly approvedBy: string | null;
      readonly approvedAt: string;
      readonly configured: boolean;
    } | null;
  } | null;
}
