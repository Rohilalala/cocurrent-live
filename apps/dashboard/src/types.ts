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
