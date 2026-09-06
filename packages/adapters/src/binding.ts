/**
 * An explicit trusted binding, established by the caller (the local pairing/companion setup),
 * not by this module.
 *
 * This is deliberately NOT authentication. It carries no credential and proves nothing to the
 * server; the server resolves membership, role and device identity itself. Its only job here is
 * to name the project, session and worktree this adapter instance is allowed to speak for, plus
 * the approved spec revision the caller currently expects, so a reply addressed to some other
 * project/session or built on a different revision can be refused locally instead of presented.
 */
export interface AdapterBinding {
  readonly projectId: string;
  readonly sessionId: string;
  /** Identifies the worktree this instance serves. Never inferred from `process.cwd()`. */
  readonly worktreeId: string;
  /**
   * The approved specification revision the caller believes is active. A context built on a
   * different revision is stale (or ahead) and must not be presented as ready.
   */
  readonly expectedSpecRevision: number;
}

/** Shared id shape from specs/protocol.schema.json; used only to reject obviously unusable input. */
const ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;

export interface BindingProblem {
  readonly field: string;
  readonly message: string;
}

/**
 * Structural check on a caller-supplied binding.
 *
 * A null or malformed binding is refused even where the generic request schema would permit a
 * null `projectId`/`sessionId`: the wire contract allows unbound calls for other flows, but this
 * gateway will not submit intent without knowing who it is speaking for.
 */
export function bindingProblems(binding: AdapterBinding | null | undefined): BindingProblem[] {
  if (binding === null || binding === undefined) {
    return [{ field: "", message: "an explicit binding is required; none was supplied" }];
  }
  if (typeof binding !== "object" || Array.isArray(binding)) {
    return [{ field: "", message: "binding must be an object" }];
  }
  const problems: BindingProblem[] = [];
  for (const field of ["projectId", "sessionId", "worktreeId"] as const) {
    const value: unknown = binding[field];
    if (typeof value !== "string" || !ID_PATTERN.test(value)) {
      problems.push({ field, message: `${field} must match the approved id pattern` });
    }
  }
  const revision: unknown = binding.expectedSpecRevision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) {
    problems.push({
      field: "expectedSpecRevision",
      message: "expectedSpecRevision must be a non-negative integer",
    });
  }
  return problems;
}

/** True when two bindings name the same project, session and worktree. */
export function sameBinding(a: AdapterBinding, b: AdapterBinding): boolean {
  return (
    a.projectId === b.projectId && a.sessionId === b.sessionId && a.worktreeId === b.worktreeId
  );
}
