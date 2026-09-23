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
