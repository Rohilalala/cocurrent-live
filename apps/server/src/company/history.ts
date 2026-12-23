import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

/**
 * The record of company and team changes (`pilot_company_history`, append-only, migration 0021).
 * Call it in the SAME transaction as the change, and only when something changed. A company's
 * admins read it with the operator actions (operator.ts).
 */

export interface CompanyChange {
  readonly organizationId: string;
  readonly actorId: string;
  readonly action:
    | "member.added"
    | "member.removed"
    | "member.role_changed"
    | "team.created"
    | "team.renamed"
    | "team.moved"
    | "team.removed"
    | "team.member_added"
    | "team.member_removed"
    | "team.manager_added"
    | "team.manager_removed";
  readonly targetId?: string;
  readonly team?: { readonly id: string; readonly name: string };
  readonly oldTeamName?: string;
  readonly oldRole?: string;
  readonly newRole?: string;
}

export async function recordCompanyChange(db: Pool | PoolClient, c: CompanyChange): Promise<void> {
  await db.query(
    `INSERT INTO pilot_company_history (id, organization_id, actor_user_id, action, target_user_id,
                                        team_id, team_name, old_team_name, old_role, new_role)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      randomUUID(),
      c.organizationId,
      c.actorId,
      c.action,
      c.targetId ?? null,
      c.team?.id ?? null,
      c.team?.name ?? null,
      c.oldTeamName ?? null,
      c.oldRole ?? null,
      c.newRole ?? null,
    ],
  );
}
