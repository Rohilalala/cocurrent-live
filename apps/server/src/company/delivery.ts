import type { Pool, PoolClient } from "pg";
import { readApprovedSpec } from "../collab/spec.js";
import type { ContextApprovedSource } from "../pilot/context.js";

/**
 * The active approved revision as a context source (docs/company-dashboard/SPEC.md §7, D8).
 * Read inside the caller's snapshot, re-hashed by `readApprovedSpec`; null before the first
 * approval, which is also what keeps pilot knowledge delivered until then.
 */
export async function approvedContext(
  db: Pick<Pool | PoolClient, "query">,
  projectId: string,
): Promise<ContextApprovedSource | null> {
  const head = await db.query<{ revision: number | null }>(
    "SELECT max(revision) AS revision FROM collab_spec_revisions WHERE pilot_project_id = $1",
    [projectId],
  );
  const revision = head.rows[0]?.revision ?? null;
  if (revision === null) return null;
  const spec = await readApprovedSpec(db, projectId, revision);
  return { revision: spec.revision, graph: spec.graph };
}
